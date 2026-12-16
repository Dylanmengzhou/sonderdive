import { Omni } from './omni.js'
import { permitted } from './navigation.js'

const rate = 16000
const ms = (start) => Math.round(performance.now() - start)
const boundary = (e) =>
  Number.isSafeInteger(e?.startSample) &&
  Number.isSafeInteger(e?.endSample) &&
  e.startSample >= 0 &&
  e.startSample < e.endSample

// Suppress cursor blinks in the *same* window. Always sample a new
// window and always use a fresh native observation for the actual click.
export function newView(previous, frame) {
  if (
    !previous ||
    previous.pid !== frame.pid ||
    previous.token !== frame.token ||
    previous.width !== frame.width ||
    previous.height !== frame.height
  )
    return true
  if (previous.jpeg === frame.jpeg) return false
  if (!previous.thumb || !frame.thumb) return true
  const a = Buffer.from(previous.thumb, 'base64'),
    b = Buffer.from(frame.thumb, 'base64')
  if (a.length !== 6912 || b.length !== 6912) return true
  let changed = 0,
    distance = 0
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i])
    if (d > 16) changed++
    distance += d
  }
  return changed >= 12 || distance >= 3500
}

// Match the VAD's absolute sample numbers to the unmodified microphone bytes.
// Capturing ahead of the recognizer must not leak a *later* command into this one.
export class AVInput {
  buffer = Buffer.alloc(rate * 2 * 40)
  bytes = 0
  constructor({ bridge, trace, scope = () => true, model = new Omni(), timeout = 14000, desktop = false }) {
    Object.assign(this, { bridge, trace, scope, model, timeout, desktop })
  }
  warm() {
    return this.model.warm()
  }
  audio(chunk) {
    const b = this.buffer
    const start = this.bytes % b.length
    if (chunk.length > b.length) throw Error('麦克风数据超出缓存')
    const n = chunk.copy(b, start)
    if (n < chunk.length) chunk.copy(b, 0, n)
    this.bytes += chunk.length
  }
  read(start, end) {
    const b = this.buffer
    if (2 * start < this.bytes - b.length || end * 2 > this.bytes || end <= start)
      throw Error('原声音频与转写时间未对齐')
    const data = Buffer.alloc((end - start) * 2)
    const n = b.copy(data, 0, (start * 2) % b.length)
    if (n < data.length) b.copy(data, n)
    return data
  }
  // Both devices produced matching data for this utterance. GPU submission
  // and the later model result are separately acknowledged via finishLive.
  get paired() {
    return !!this.turn?.paired && !this.turn?.error
  }
  get connected() {
    return !!this.turn?.sent && !this.turn?.error
  }
  begin(request, e) {
    this.cancel('new_onset')
    const t = (this.turn = {
      start: e.startSample,
      next: e.startSample,
      began: performance.now(),
      frames: 0,
      segments: 0,
      queued: 0,
      sent: 0,
      encoded: 0,
      visual: 0,
      text: '',
      trace: (ev) => this.trace(ev, request),
      chain: Promise.resolve(),
      ready: Promise.withResolvers(),
      result: Promise.withResolvers(),
    })
    // A caller can legitimately consume just one promise, or cancel during
    // speech before either is ever requested.
    t.ready.promise.catch(() => {})
    t.result.promise.catch(() => {})
    t.trace({ event: 'av_begin', startSample: t.start })
    try {
      if (!boundary(e)) throw Error('没有语音起点')
      t.session = this.model.begin((msg) => this.receive(t, msg))
      t.frame = this.capture(t)
      // VAD pre-roll is already real, non-padded PCM at onset.
      if (e.endSample - e.startSample >= 4800) {
        this.enqueue(t, e.endSample - 1600, t.frame)
      }
    } catch (error) {
      this.fail(t, error)
    }
  }
  capture(t) {
    // Coalesce reads within a turn, independently of the desktop observer.
    // Never reuse a promise across two utterances.
    if (t.reading) return t.reading
    const read = (this.pending ?? Promise.resolve())
      .then(() => {
        if (this.turn === t && !t.error) return this.fetchFrame(t)
      })
      .finally(() => {
        if (this.pending === read) this.pending = undefined
        if (t.reading === read) t.reading = undefined
      })
    this.pending = t.reading = read
    return read
  }
  async fetchFrame(t) {
    try {
      const frame = this.desktop
        ? await this.bridge.ask('computerFrame', { preview: true })
        : await this.bridge.ask('videoFrame')
      if (this.turn !== t || t.error) return
      if (!this.scope(frame)) throw Error('视频窗口已切换')
      if (!this.desktop) permitted(frame.bundle ?? '')
      if (!frame.jpeg || !frame.pid || !frame.seq) throw Error('没有有效的窗口视频')
      return frame
    } catch (error) {
      if (this.turn === t && !t.error) t.trace({ event: 'av_frame_missed', reason: error.message })
    }
  }
  advance(e) {
    const t = this.turn
    if (!t || t.error || t.final) return
    if (!boundary(e) || e.startSample !== t.start) return this.fail(t, Error('语音时序错误'))
    // Keep at least 100 ms for the final audio unit.
    while (!t.error) {
      const step = t.next === t.start ? rate / 2 : rate
      if (e.endSample - t.next < step + 1600) break
      this.enqueue(t, t.next + step, t.frame)
      t.frame = this.capture(t)
    }
  }
  enqueue(t, end, frame, last = false) {
    const start = t.next
    if (end <= start || end - t.start > rate * 32) return this.fail(t, Error('语音长度超出单次处理范围'))
    t.next = end
    t.queued++
    t.chain = t.chain
      .then(async () => {
        if (this.turn !== t || t.error) return
        let input = await frame
        if (this.turn !== t || t.error) return
        if (!input) {
          const latest = await this.capture(t)
          if (this.turn !== t || t.error) return
          input = latest
          if (!input && last) input = await this.capture(t)
          if (this.turn !== t || t.error) return
        }
        if (!input) throw Error('没有收到窗口视频，请把要操作的窗口放到前台再说一次')
        const pcm = this.read(start, end)
        // Do not queue every animation frame on a slow GPU. Preserve all audio,
        // the initial view, and the last view at the end of speech.
        const include = newView(t.last, input) && (!t.last || last || t.queued - t.segments <= 2)
        const image = include ? input.jpeg : undefined
        // Set the acknowledgement before push: a local transport can report
        // 'encoded' synchronously. Only this acknowledgement unlocks the
        // next segment and, after the last segment, actual text generation.
        const ack = Promise.withResolvers()
        t.waiting = { visual: include, index: ++t.segments, resolve: ack.resolve }
        if (image && pcm.length && !t.paired) {
          t.paired = true
          t.trace({ event: 'av_paired', samples: pcm.length / 2, videoSeq: input.seq, ms: ms(t.began) })
        }
        await t.session.push(pcm, image)
        if (this.turn !== t || t.error) return
        if (image) {
          t.last = input
          t.frames++
        }
        t.sent = end - t.start
        t.trace({
          event: 'av_input',
          index: t.segments,
          startSample: start,
          endSample: end,
          app: input.app,
          videoSeq: input.seq,
          videoAt: input.at,
          width: input.width,
          height: input.height,
          visual: include,
          image,
          ms: ms(t.began),
        })
        this.notifyReady(t)
        await ack.promise
      })
      .catch((error) => this.fail(t, error))
  }
  receive(t, msg) {
    if (this.turn !== t || t.error) return
    if (msg.event === 'encoded') {
      const u = t.waiting
      if (!u || msg.index !== u.index || u.visual !== msg.visual || !(msg.added > 0))
        return this.fail(t, Error('模型没有确认本段音视频'))
      t.waiting = undefined
      u.resolve()
      t.encoded++
      if (msg.visual) t.visual++
      t.trace({
        event: 'av_encoded',
        index: msg.index,
        visual: msg.visual,
        tokens: msg.added,
        beforeFinal: !t.final,
        ms: ms(t.began),
      })
    } else if (msg.event === 'text') t.text += msg.text
    else if (msg.event === 'error') this.fail(t, Error(msg.message))
    else if (msg.event === 'done') {
      if (!t.submitted || !t.text.trim() || !t.visual || t.frames !== t.visual || t.encoded !== t.segments){
        t.trace({event:'av_incomplete',submitted:t.submitted,summaryPresent:!!t.text.trim(),frames:t.frames,visual:t.visual,encoded:t.encoded,segments:t.segments})
        return this.fail(t, Error('MiniCPM 没有完整接收语音和画面'))
      }
      const result = { summary: t.text.trim(), frames: t.visual, samples: t.next - t.start }
      t.trace({
        event: 'av_result',
        ...result,
        segments: t.segments,
        afterSpeechMs: ms(t.final),
        ms: ms(t.began),
      })
      this.clear(t)
      t.ready.resolve(result)
      t.result.resolve(result)
    }
  }
  finish(e, signal) {
    return this.finishLive(e, signal).result
  }
  notifyReady(t) {
    if (!t.final || !t.frames || !t.sent || t.announced || t.error || this.turn !== t) return
    t.announced = true
    const evidence = { frames: t.frames, samples: t.sent, pending: true }
    t.trace({ event: 'av_submitted', ...evidence, afterSpeechMs: ms(t.final) })
    t.ready.resolve(evidence)
  }
  finishLive(e, signal) {
    const t = this.turn
    if (!t) {
      const failed = Promise.reject(Error('未收到本轮音视频'))
      failed.catch(() => {})
      return { ready: failed, result: failed }
    }
    const handle = { ready: t.ready.promise, result: t.result.promise }
    if (t.final) return handle
    if (t.error) {
      this.clear(t)
      return handle
    }
    if (
      !boundary(e) ||
      e.startSample !== t.start ||
      e.endSample <= t.next ||
      e.endSample * 2 > this.bytes
    ) {
      this.fail(t, Error('语音末尾与音频不一致'))
      this.clear(t)
      return handle
    }
    t.final = performance.now()
    t.signal = signal
    t.abort = () => this.fail(t, signal.reason)
    if (signal.aborted) {
      t.abort()
      return handle
    }
    signal.addEventListener('abort', t.abort, { once: true })
    t.timer = setTimeout(() => {
      this.fail(t, Error('MiniCPM 处理超时，已停止本轮操作'))
    }, this.timeout)
    // Sample at speech end, not when a potentially slow GPU reaches the tail.
    this.enqueue(t, e.endSample, this.capture(t), true)
    this.notifyReady(t)
    t.chain
      .then(() => {
        if (this.turn === t && !t.error) {
          t.submitted = true
          t.session.end()
        }
      })
      .catch((error) => this.fail(t, error))
    return handle
  }
  clear(t) {
    if (this.turn === t) this.turn = undefined
    clearTimeout(t.timer)
    t.signal?.removeEventListener('abort', t.abort)
    t.waiting?.resolve()
    t.session?.cancel()
  }
  fail(t, error) {
    if (this.turn !== t || t.error) return
    t.error = error
    t.trace({ event: 'av_failed', reason: error.message })
    if (t.final) this.clear(t)
    else {
      t.waiting?.resolve()
      t.session?.cancel()
    }
    t.ready.reject(error)
    t.result.reject(error)
  }
  cancel(reason) {
    const t = this.turn
    if (!t) return
    this.clear(t)
    t.trace({ event: 'av_cancelled', reason })
    const error = Error('本次音视频已中断')
    t.ready.reject(error)
    t.result.reject(error)
  }
  close() {
    this.cancel('close')
    this.model.close()
    this.buffer.fill(0)
    this.bytes = 0
  }
}
