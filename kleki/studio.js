import { blank, desired } from './plan.js'
import { collectStrokes } from './stream-paths.js'
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const ms = (start) => Math.round(performance.now() - start)

// Generate from a blank document while the browser loads. No browser or
// brush is available here. Bind the stream only after the live blank check.
export function prepareSketch(brain, goal, signal) {
  let pending = '',
    consume
  const result = brain.plan({
    goal,
    signal,
    sketch: { base: blank(), final: true, original: true },
    onDelta(delta) {
      if (signal.aborted) return
      if (consume) consume(delta)
      else if (pending.length + delta.length <= 128 * 1024) pending += delta
    },
  })
  result.catch(() => {})
  return {
    goal,
    attach(onDelta) {
      signal.throwIfAborted()
      consume = onDelta
      if (pending) consume(pending)
      pending = ''
      return result
    },
  }
}

// One owner of the native brush. Superseding a drawing fences unfinished
// batches; the next revision diffs against strokes actually acknowledged.
export class Brush {
  painted = []
  epoch = 0
  queue = Promise.resolve()
  constructor(surface) {
    this.surface = surface
  }
  stop() {
    this.epoch++
  }
  render(doc, notify, { fast = false, restart = false } = {}) {
    const epoch = ++this.epoch
    const valid = () => epoch === this.epoch
    const job = this.queue.then(async () => {
      if (!valid()) return
      await this.surface.check()
      const strokes = doc.strokes
      let keep = 0
      while (
        !restart &&
        keep < Math.min(this.painted.length, strokes.length) &&
        same(this.painted[keep], strokes[keep])
      )
        keep++
      const editing = this.painted.length > keep
      if (editing && valid()) {
        const n = this.painted.length - keep
        await this.surface.rewind(keep)
        this.painted.length = keep
        notify({ event: 'pen_rewind', count: n, kept: keep })
      }
      for (let i = keep; valid() && i < strokes.length; i++) {
        const stroke = strokes[i]
        const duration = fast || editing ? 0 : i === 0 ? 295 : i < 6 ? 128 : 48
        const n = await this.surface.stroke(stroke, duration)
        if (n !== i + 1) throw Error('笔画数量不同步，已停笔')
        this.painted.push(stroke)
        if (i === keep) {
          const check = await this.surface.verify()
          if (!check.ink) throw Error('Kleki 未显示笔画')
          notify({ event: 'pen_visible', part: stroke.part, ...check })
        }
        notify({ event: 'pen_stroke', index: n, part: stroke.part })
      }
      if (!valid()) return
      const verified = await this.surface.verify()
      if (verified.count !== strokes.length || !!verified.ink !== !!strokes.length)
        throw Error('画面核验失败，已停笔')
      notify({ event: 'pen_verified', ...verified })
      return verified
    })
    this.queue = job.catch(() => {})
    return job
  }
}

// Speech prefixes are cumulative. Every plan in an utterance describes the
// desired revision relative to one frozen base, never relative to a preview.
export class Studio {
  doc = blank()
  back = []
  forward = []
  constructor({ surface, brain, show, trace, available = () => true, original = false }) {
    Object.assign(this, { surface, brain, show, trace, available, original })
    this.brush = new Brush(surface)
  }
  begin(id) {
    this.cancel('new_speech')
    const t = (this.turn = {
      base: this.doc,
      id,
      controller: new AbortController(),
      started: performance.now(),
      prefix: '',
      issued: '',
      requests: 0,
      final: false,
      applied: '',
      action: null,
    })
    t.log = (e) => this.trace({ ...e, ms: ms(t.started), beforeFinal: !t.final }, id)
    this.brain.warm?.()
    t.log({ event: 'pen_begin', title: t.base.title })
  }
  partial(e) {
    const t = this.turn
    if (!t || t.final || e.speculative || e.flushing || !e.text?.trim()) return
    t.prefix = e.text.trim()
    this.schedule(t)
  }
  schedule(t) {
    if (this.turn !== t || t.final || t.timer || t.flight || t.requests >= 6 || t.prefix === t.issued)
      return
    if (t.prefix.length < 3) return
    const wait = t.lastCall == null ? 60 : Math.max(60, t.lastCall + 490 - performance.now())
    t.timer = setTimeout(() => {
      t.timer = null
      if (this.turn !== t || t.final) return
      if (!this.available()) {
        this.schedule(t)
        return
      }
      this.start(t, false).catch(() => {})
    }, wait)
  }
  start(t, final) {
    const text = (t.issued = t.prefix)
    t.requests++
    t.lastCall = performance.now()
    const signal = AbortSignal.any([t.controller.signal, AbortSignal.timeout(final ? 24000 : 3200)])
    const task = this.decide(t, text, final, signal)
      .catch((err) => {
        if (t.controller.signal.aborted) return
        t.log({ event: 'pen_plan_error', reason: err.message })
        if (final) throw err
      })
      .finally(() => {
        if (t.flight === task) t.flight = null
        this.schedule(t)
      })
    t.flight = task
    return task
  }
  async decide(t, text, final, signal) {
    t.log({ event: 'pen_plan', text, final })
    let action, doc, feedback
    for (let i = 0; i < (final ? 2 : 1); i++) {
      const fresh = this.original && final && !t.base.strokes.length
      const onDelta = fresh
        ? collectStrokes((partial) => {
            if (signal.aborted || this.turn !== t) return
            let preview
            try {
              preview = desired(t.base, partial, undefined, undefined, true)
            } catch {
              return
            } // The complete plan has its own validation and retry.
            t.log({ event: 'pen_preview', count: preview.strokes.length })
            t.preview = preview
            t.paint = this.brush.render(preview, t.log, { fast: true }).catch((error) => {
              t.drawError = error
            })
          })
        : undefined
      const result =
        i === 0 && fresh && t.prepared?.goal === text
          ? await t.prepared.attach(onDelta)
          : await this.brain.plan({
              goal: text,
              sketch: { base: t.base, final, feedback, original: this.original },
              onDelta,
              signal,
            })
      signal.throwIfAborted()
      if (this.turn !== t) return
      if (t.prefix !== text && !t.prefix.startsWith(text)) {
        t.log({ event: 'pen_discarded', reason: 'revised_speech' })
        return
      }
      action = result.action
      try {
        doc = desired(t.base, action, this.back.at(-1), this.forward.at(-1), this.original)
        break
      } catch (e) {
        if (i || !final) throw e
        feedback = e.message
      }
    }
    t.log({ event: 'pen_decision', op: action.op, title: action.title, changes: action.changes })
    if (action.op === 'wait') {
      if (!final || (!t.applied && !t.preview)) return
      // A correction can withdraw a provisional interpretation.
      doc = t.base
    }
    if (action.op === 'stop') {
      this.brush.stop()
      t.stopped = true
      t.applied = text
      t.action = action
      return
    }
    if (!final && (['clear', 'undo', 'redo'].includes(action.op) || !doc?.strokes.length)) return
    if (!doc) return
    t.stopped = false
    t.action = action
    t.applied = text
    if (same(doc, t.target) && !t.drawError && !t.preview) return
    const restart = !t.target && action.op === 'draw' && same(t.base, doc)
    t.target = doc
    t.drawError = null
    this.show('Kleki · ' + (doc.title || '线稿') + ' · 正在落笔')
    t.paint = this.brush.render(doc, t.log, { restart }).catch((err) => {
      t.drawError = err
      t.log({ event: 'pen_failed', reason: err.message })
    })
  }
  commit(t) {
    const doc = t.target,
      op = t.action?.op
    if (!doc || t.drawError || same(doc, t.base)) return
    if (op === 'undo') {
      this.back.pop()
      this.forward.push(t.base)
    } else if (op === 'redo') {
      this.forward.pop()
      this.back.push(t.base)
    } else {
      this.back.push(t.base)
      this.forward.length = 0
    }
    if (this.back.length > 32) this.back.shift()
    this.doc = doc
  }
  async finish(text, signal, prepared) {
    const t = this.turn
    if (!t) throw Error('没有活动画布语音')
    t.final = true
    t.prepared = prepared
    t.prefix = text
    clearTimeout(t.timer)
    const abort = () => {
      if (this.turn === t) this.cancel('abort')
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      signal.throwIfAborted()
      if (t.flight) await t.flight
      signal.throwIfAborted()
      if (this.turn !== t) return
      if (t.applied !== text || t.drawError) await this.start(t, true)
      if (t.paint) await t.paint
      signal.throwIfAborted()
      if (this.turn !== t) return
      if (t.drawError) throw t.drawError
      this.commit(t)
      this.turn = null
      if (t.stopped) return '已停笔 · 可继续修改'
      if (!t.applied || t.action?.op === 'wait') return 'Kleki · 请说想画什么或怎么改'
      return 'Kleki · ' + this.doc.title + ' · ' + this.brush.painted.length + ' 笔 · 可以接着改'
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }
  cancel(reason) {
    const t = this.turn
    if (!t) return
    this.turn = null
    clearTimeout(t.timer)
    t.controller.abort()
    this.brush.stop()
    if (t.target && !t.drawError) this.commit(t)
    t.log({ event: 'pen_stop', reason })
  }
}
