import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { speech } from './bridge.js'
import { asrContext } from './asr-context.js'
import { audioPacket, configPacket, openVolc, readPacket } from './volc-protocol.js'
export { readVolcKey } from './volc-protocol.js'

const samplesPerPacket = 1024 // 64 ms, aligned to the fast VAD watermark
const rate = 16000
const ms = (s) => Math.round(performance.now() - s.start)
const dispose = (socket) => {
  if (socket && socket.readyState < 2) socket.terminate()
}

// VAD reports absolute sample positions. Its reads can lag behind the mic;
// never stream ahead of that watermark, including at pauses between commands.
class AudioRing {
  bytes = 0
  buffer = Buffer.alloc(40 * rate * 2)
  arrivals = []
  write(data) {
    const at = this.bytes % this.buffer.length
    if (data.length > this.buffer.length) throw Error('音频写入过长')
    const first = data.copy(this.buffer, at)
    if (first < data.length) data.copy(this.buffer, 0, first)
    this.bytes += data.length
    this.arrivals.push({ end: this.bytes / 2, at: performance.now() })
    const oldest = (this.bytes - this.buffer.length) / 2
    while (this.arrivals[0]?.end <= oldest) this.arrivals.shift()
  }
  // Use arrival of the real PCM block containing the VAD end. This includes
  // both local processing time and cloud latency, even if the mic later stalls.
  // Device buffering before the block arrived cannot be measured here.
  timing({ startSample, endSample, voiceEndSample }) {
    if (
      !Number.isSafeInteger(voiceEndSample) ||
      !(startSample < voiceEndSample && voiceEndSample <= endSample) ||
      voiceEndSample * 2 <= this.bytes - this.buffer.length
    )
      return {}
    const stamp = this.arrivals.find((entry) => entry.end >= voiceEndSample)
    if (!stamp) return {}
    const lag = performance.now() - stamp.at + ((stamp.end - voiceEndSample) * 1000) / rate
    return { voiceEndSample, voiceEndLagMs: Math.round(lag) }
  }
  read(start, end) {
    const from = start * 2,
      to = end * 2
    if (
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(to) ||
      from < 0 ||
      to <= from ||
      this.bytes - from > this.buffer.length ||
      to > this.bytes
    )
      throw Error('音频时序失效')
    const part = Buffer.allocUnsafe(to - from)
    const copied = this.buffer.copy(part, 0, from % this.buffer.length)
    if (copied < part.length) this.buffer.copy(part, copied, 0, part.length - copied)
    return part
  }
}

// Keep the existing speech() event and stdin contract for AVInput, the
// planner and review gate. Each utterance owns one independent WS request.
// The local decoder continuously shadows the cloud without mixing hypotheses.
export function volcSpeech(
  publish,
  {
    key,
    context = () => ({}),
    trace = () => {},
    local = speech,
    connect = openVolc,
    finalTimeout = 1550,
    warm = true,
  } = {},
) {
  const emitter = new EventEmitter()
  const audio = new AudioRing()
  const stdin = (emitter.stdin = new PassThrough())
  let turn,
    standby,
    closed = false,
    exitArgs,
    serial = 0
  let unavailableUntil = 0
  const available = () => key && performance.now() >= unavailableUntil
  const report = (s, event, details = {}) => {
    if (!closed) trace({ event, segment: s.id, ms: ms(s), ...details })
  }

  function preheat() {
    if (!warm || closed || turn || standby || !available() || exitArgs) return
    try {
      const ws = (standby = connect(key))
      const clear = () => {
        if (standby === ws) standby = undefined
      }
      ws.on('error', clear)
      ws.once('close', clear)
    } catch {
      standby = undefined
    }
  }

  function finish(s, cloudText) {
    if (closed || turn !== s || !s.endpoint) return
    turn = undefined
    clearTimeout(s.timer)
    clearTimeout(s.lifetime)
    const text = cloudText || s.endpoint.text || ''
    const provider = cloudText ? 'volcengine' : 'local'
    const event = text ? 'final' : 'empty'
    const timing = audio.timing(s.endpoint)
    report(s, cloudText ? 'asr_cloud_final' : 'asr_local_final', {
      provider,
      text,
      localText: s.endpoint.text,
      afterEndpointMs: ms(s) - s.endedAt,
      firstPartialMs: s.firstPartial,
      samples: s.endpoint.endSample - s.origin,
      ...timing,
    })
    if (cloudText && s.socket?.readyState === 1) s.socket.close()
    else dispose(s.socket)
    publish({ ...s.endpoint, ...timing, provider, event, text, allowHistory: !!s.allowHistory })
    if (exitArgs) exit(...exitArgs)
    else if (!s.failed) preheat()
  }
  function fail(s, reason) {
    if (closed || turn !== s || s.failed) return
    s.failed = true
    if (reason === 'handshake' || reason.startsWith('service_')) unavailableUntil = performance.now() + 5000
    report(s, 'asr_fallback', { reason })
    dispose(s.socket)
    if (s.endpoint) finish(s)
  }
  function pump(s) {
    if (s.failed || turn !== s || closed || s.socket?.readyState !== 1 || !s.config) return
    try {
      if (!s.sent) {
        s.socket.send(s.config)
        s.sent = true
        report(s, 'asr_connected')
      }
      // Don't delay an exact-size chunk by another packet. At EOF a
      // zero-length final packet can terminate an already complete stream.
      while (s.limit - s.cursor >= samplesPerPacket || (s.sealed && !s.ended)) {
        const end = Math.min(s.cursor + samplesPerPacket, s.limit)
        if (s.socket.bufferedAmount > 256 * 1024) return fail(s, 'congestion')
        const last = !!s.sealed && end === s.limit
        if (end < s.cursor) throw Error('invalid_position')
        s.socket.send(audioPacket(end === s.cursor ? Buffer.alloc(0) : audio.read(s.cursor, end), last))
        s.cursor = end
        if (last) s.ended = true
      }
    } catch {
      fail(s, 'audio_stream')
    }
  }
  function seal(s, e) {
    if (s.failed || s.sealed) return
    s.sealed = true
    s.endedAt = ms(s)
    s.limit = e.endSample
    s.timer = setTimeout(() => fail(s, 'final_timeout'), finalTimeout)
    pump(s)
  }
  function receive(s, data) {
    if (closed || turn !== s || s.failed || s.cloudText) return
    let value
    try {
      value = readPacket(data)
    } catch {
      return fail(s, 'invalid_response')
    }
    if (value.error) return fail(s, value.error)
    const { text, last } = value
    if (text.includes(key)) return fail(s, 'invalid_response')
    if (last) {
      if (!s.ended) return fail(s, 'early_final')
      if (!text) return fail(s, 'empty_result')
      if (s.endpoint) return finish(s, text)
      // The server may win the race against the local decoder's last pass.
      // Preserve its answer but publish exactly once with the local boundary.
      clearTimeout(s.timer)
      s.cloudText = text
      return
    }
    if (!text || s.sealed || s.last === text) return
    s.last = text
    s.firstPartial ??= ms(s)
    report(s, 'asr_cloud_partial', { text })
    publish({
      event: 'partial',
      provider: 'volcengine',
      text,
      ...(s.localHint && s.localHint !== text ? { localHint: s.localHint } : {}),
      flushing: false,
      speculative: false,
      audioMs: Math.round((s.limit - s.onset) / 16),
    })
  }
  function begin(e) {
    // If speech resumes while a server final is outstanding, complete the old
    // boundary once, before forwarding the new onset. Late frames are ignored.
    if (turn) fail(turn, 'next_utterance')
    if (closed) return
    const s = (turn = {
      id: ++serial,
      start: performance.now(),
      origin: e.startSample,
      onset: e.endSample,
      cursor: e.startSample,
      limit: e.endSample,
    })
    publish(e)
    if (closed || turn !== s) return
    if (!available()) return fail(s, key ? 'cooldown' : 'no_key')
    try {
      const ws = (s.socket = standby && standby.readyState < 2 ? standby : connect(key))
      standby = undefined
      ws.on('error', () => {
        if (!s.cloudText) fail(s, s.sent ? 'transport' : 'handshake')
      })
      ws.once('close', () => {
        if (!s.cloudText) fail(s, 'closed')
      })
      ws.on('message', (data) => receive(s, data))
      ws.once('open', () => pump(s))
      s.lifetime = setTimeout(() => fail(s, 'utterance_limit'), 34000)
      Promise.resolve(context())
        .then((input) => {
          if (closed || turn !== s || s.failed) return
          s.allowHistory = !input?.review
          const selected = asrContext(input)
          s.config = configPacket(selected)
          report(s, 'asr_context', selected.stats)
          pump(s)
        })
        .catch(() => fail(s, 'context'))
    } catch {
      fail(s, 'handshake')
    }
  }
  function event(e) {
    if (closed) return
    if (e.event === 'ready') {
      preheat()
      return publish({ ...e, provider: key ? 'volcengine' : 'local' })
    }
    if (e.event === 'onset') return begin(e)
    const s = turn
    if (!s) return
    if (e.event === 'partial') {
      if (e.text && !e.flushing) s.localHint = e.text
      if (s.failed) publish({ ...e, provider: 'local' })
      // Let local captions pre-plan ahead of the cloud, never supersede its
      // text or authorize input. Only the primary stream can back a prefix.
      else if (
        !e.flushing &&
        !s.sealed &&
        e.text &&
        (!s.last || (e.text !== s.last && e.text.startsWith(s.last)))
      ) {
        publish({ ...e, provider: 'local', speculative: true })
      }
      return
    }
    if (e.event === 'position') {
      if (
        s.sealed ||
        e.startSample !== s.origin ||
        !Number.isSafeInteger(e.endSample) ||
        e.endSample < s.limit ||
        e.endSample * 2 > audio.bytes
      )
        return fail(s, 'clock')
      s.limit = e.endSample
      if (e.flushing) seal(s, e)
      else pump(s)
      return publish(e)
    }
    if (e.event !== 'final' && e.event !== 'empty') return
    s.endpoint = e
    s.endedAt ??= ms(s)
    if (s.failed) return finish(s)
    if (
      e.startSample !== s.origin ||
      !Number.isSafeInteger(e.endSample) ||
      e.endSample < s.limit ||
      e.endSample * 2 > audio.bytes ||
      (s.sealed && e.endSample !== s.limit)
    )
      return fail(s, 'clock')
    if (s.cloudText) return finish(s, s.cloudText)
    // Disarm pending local timers immediately, while awaiting the second pass.
    publish({
      event: 'partial',
      text: s.last ?? '',
      provider: 'volcengine',
      audioMs: e.audioMs,
      flushing: true,
      speculative: false,
    })
    if (closed || turn !== s) return
    seal(s, e)
  }
  function stop() {
    closed = true
    if (turn) {
      clearTimeout(turn.timer)
      clearTimeout(turn.lifetime)
      dispose(turn.socket)
    }
    dispose(standby)
    standby = turn = undefined
    stdin.destroy()
    audio.arrivals.length = 0
    audio.buffer.fill(0)
  }
  function exit(...args) {
    if (closed) return
    if (turn?.endpoint) {
      exitArgs = args
      return
    }
    stop()
    emitter.emit('exit', ...args)
    emitter.emit('close', ...args)
  }
  const child = local(event, { fastClock: !!key })
  child.once('error', (error) => {
    if (!closed) emitter.emit('error', error)
  })
  child.once('close', exit)
  stdin.on('data', (chunk) => audio.write(chunk))
  stdin.pipe(child.stdin)
  emitter.cancelTurn = () => {
    if (turn) fail(turn, 'manual')
  }
  emitter.kill = () => {
    stop()
    return child.kill()
  }
  return emitter
}
