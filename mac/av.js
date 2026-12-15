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
  constructor({ bridge, trace, scope = () => true, model = new Omni(), timeout = 14000 }) {
    Object.assign(this, { bridge, trace, scope, model, timeout })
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
  get connected() {
    return !!this.turn?.available && !this.turn?.error
  }
  begin(request, e) {
    this.cancel('new_onset')
    const t = (this.turn = {
      start: e.startSample,
      next: e.startSample,
      began: performance.now(),
      frames: 0,
      segments: 0,
      encoded: 0,
      visual: 0,
      text: '',
      units: [],
      trace: (ev) => this.trace(ev, request),
      chain: Promise.resolve(),
      result: Promise.withResolvers(),
    })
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
    // The Swift video feed has exactly one pending read. Share a slow first
    // frame within a turn, and never reuse that promise across two utterances.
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
      const frame = await this.bridge.ask('videoFrame')
      if (this.turn !== t || t.error) return
      if (!this.scope(frame)) throw Error('视频窗口已切换')
      permitted(frame.bundle ?? '')
      if (!frame.jpeg || !frame.pid || !frame.seq) throw Error('没有有效的窗口视频')
      t.available = true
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
    t.chain = t.chain
      .then(async () => {
        let input = await frame
        if (this.turn !== t || t.error) return
        if (!input || last) {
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
        const include = newView(t.last, input) && (last || t.segments - t.encoded < 2)
        const image = include ? input.jpeg : undefined
        if (image) {
          t.last = input
          t.frames++
        }
        t.units.push({ visual: include })
        t.segments++
        t.session.push(pcm, image)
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
      })
      .catch((error) => this.fail(t, error))
  }
  receive(t, msg) {
    if (this.turn !== t || t.error) return
    if (msg.event === 'encoded') {
      const u = t.units[t.encoded]
      if (!u || msg.index !== t.encoded + 1 || u.visual !== msg.visual || !(msg.added > 0))
        return this.fail(t, Error('模型没有确认本段音视频'))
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
      if (!t.submitted || !t.text.trim() || !t.visual || t.frames !== t.visual || t.encoded !== t.segments)
        return this.fail(t, Error('MiniCPM 没有完整接收语音和画面'))
      const result = { summary: t.text.trim(), frames: t.visual, samples: t.next - t.start }
      t.trace({
        event: 'av_result',
        ...result,
        segments: t.segments,
        afterSpeechMs: ms(t.final),
        ms: ms(t.began),
      })
      this.clear(t)
      t.result.resolve(result)
    }
  }
  finish(e, signal) {
    const t = this.turn
    if (!t) return Promise.reject(Error('未收到本轮音视频'))
    if (t.error) {
      this.clear(t)
      return t.result.promise
    }
    if (
      !boundary(e) ||
      e.startSample !== t.start ||
      e.endSample <= t.next ||
      e.endSample * 2 > this.bytes
    ) {
      this.fail(t, Error('语音末尾与音频不一致'))
      this.clear(t)
      return t.result.promise
    }
    t.final = performance.now()
    t.signal = signal
    t.abort = () => this.fail(t, signal.reason)
    if (signal.aborted) {
      t.abort()
      return t.result.promise
    }
    signal.addEventListener('abort', t.abort, { once: true })
    t.timer = setTimeout(() => {
      this.fail(t, Error('MiniCPM 处理超时，已停止本轮操作'))
      this.model.close()
    }, this.timeout)
    this.enqueue(t, e.endSample, t.frame, true)
    t.chain
      .then(() => {
        if (this.turn === t && !t.error) {
          t.submitted = true
          t.session.end()
        }
      })
      .catch((error) => this.fail(t, error))
    return t.result.promise
  }
  clear(t) {
    if (this.turn === t) this.turn = undefined
    clearTimeout(t.timer)
    t.signal?.removeEventListener('abort', t.abort)
    t.session?.cancel()
  }
  fail(t, error) {
    if (this.turn !== t || t.error) return
    t.error = error
    t.trace({ event: 'av_failed', reason: error.message })
    if (t.final) this.clear(t)
    else t.session?.cancel()
    t.result.reject(error)
  }
  cancel(reason) {
    const t = this.turn
    if (!t) return
    this.clear(t)
    t.trace({ event: 'av_cancelled', reason })
    t.result.reject(Error('本次音视频已中断'))
  }
  close() {
    this.cancel('close')
    this.model.close()
    this.buffer.fill(0)
    this.bytes = 0
  }
}
