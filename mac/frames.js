import { newView } from './av.js'
import { permitted } from './navigation.js'

export const unreadable = (frame) =>
  frame?.frameQuality?.opaque === false || frame?.frameQuality?.uniform === true

// SCStream can keep a perfectly valid still frame indefinitely. Track native
// timestamps separately from when the foreground/token was last revalidated.
export class FrameRing {
  frames = []
  listeners = new Set()
  generation = 0
  revision = 0
  running = false
  constructor({ bridge, trace = () => {}, scope = () => true, interval = 110, capacity = 12 }) {
    Object.assign(this, { bridge, trace, scope, interval, capacity })
  }
  start() {
    if (this.running) return
    this.running = true
    const generation = ++this.generation
    const poll = async () => {
      await this.refresh()
      if (generation === this.generation) this.timer = setTimeout(poll, this.interval)
    }
    poll()
  }
  stop() {
    ++this.generation
    clearTimeout(this.timer)
    this.running = false
    this.reading = undefined
    this.frames.length = 0
    this.publish()
    this.listeners.clear()
  }
  publish(frame) {
    for (const callback of [...this.listeners]) callback(frame)
  }
  watch(callback) {
    this.listeners.add(callback)
    return () => this.listeners.delete(callback)
  }
  latest(pid, token) {
    const frame = this.frames.at(-1)
    if (
      frame &&
      performance.now() - frame.seen < 550 &&
      (!pid || frame.pid === pid) &&
      (!token || frame.token === token)
    )
      return frame
  }
  refresh() {
    if (!this.running) return Promise.resolve()
    if (this.reading) return this.reading
    const id = this.generation
    const read = this.bridge
      .ask('videoFrame')
      .then((sample) => {
        if (id !== this.generation) return
        if (
          !sample?.token ||
          !Number.isSafeInteger(sample.pid) ||
          sample.pid <= 0 ||
          !Number.isSafeInteger(sample.seq) ||
          sample.seq <= 0 ||
          !sample.jpeg ||
          !this.scope(sample)
        )
          throw Error('无可用窗口帧')
        permitted(sample.bundle ?? '')
        const last = this.frames.at(-1)
        if (last && last.token === sample.token && last.seq > sample.seq) return
        const changed = newView(last, sample) || unreadable(last) !== unreadable(sample)
        if (changed) this.revision++
        const frame = { ...sample, revision: this.revision, seen: performance.now() }
        if (!changed) this.frames.pop()
        this.frames.push(frame)
        if (this.frames.length > this.capacity) this.frames.shift()
        if (changed) this.publish(frame)
        return frame
      })
      .catch((error) => {
        if (id !== this.generation || !this.frames.length) return
        this.frames.length = 0
        this.trace({ event: 'frame_gap', reason: error.message })
        this.publish()
      })
      .finally(() => {
        if (this.reading === read) this.reading = undefined
      })
    this.reading = read
    return read
  }
  // Wait for a changed view, then a short quiet period. Stop at a fixed
  // deadline even for a blinking caret, a static screen or continuous video.
  settle(previous, signal, timeout = 300, quiet = 62) {
    signal.throwIfAborted()
    if (!this.running) return Promise.resolve()
    return new Promise((resolve, reject) => {
      let timer
      const finish = () => {
        clearTimeout(deadline)
        clearTimeout(timer)
        remove()
        signal.removeEventListener('abort', finish)
        if (signal.aborted) reject(signal.reason)
        else resolve(this.latest())
      }
      const update = (frame) => {
        if (!frame) return finish()
        if (frame.revision === previous?.revision) return
        clearTimeout(timer)
        timer = setTimeout(finish, quiet)
      }
      const remove = this.watch(update)
      const deadline = setTimeout(finish, timeout)
      signal.addEventListener('abort', finish, { once: true })
      const current = this.latest()
      if (current) update(current)
    })
  }
}
