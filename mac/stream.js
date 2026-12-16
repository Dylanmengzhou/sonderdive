import { setTimeout as sleep } from 'node:timers/promises'
import { navigation, permitted, norm, destination } from './navigation.js'

const identity = (step) => step && JSON.stringify([step.op, step.appID, step.dy])
const elapsed = (s) => Math.round(performance.now() - s.start)

// The local navigation path and the visual planner share a dispatch guard.
// This path has no primitives for typing, pressing a key or clicking.
export class SpeechStream {
  constructor({
    bridge,
    apps,
    trace,
    show,
    planner,
    beforeDispatch = () => {},
    scope = () => true,
    settleMs = 140,
  }) {
    Object.assign(this, { bridge, apps, trace, show, planner, beforeDispatch, scope, settleMs })
  }
  begin(request) {
    this.cancel('new_onset')
    this.current = {
      trace: (event) => this.trace(event, request),
      start: performance.now(),
      controller: new AbortController(),
      text: '',
      probes: 0,
      attempts: 0,
      actions: [],
      // Pin the window at onset, before any async work or field scan.
      scene: this.bridge.ask('scene').catch(() => null),
    }
  }
  cancel(reason) {
    const s = this.current
    if (!s) return
    this.current = undefined
    clearTimeout(s.timer)
    s.prediction?.abort()
    s.controller.abort()
    if (s.attempts || s.candidate) s.trace({ event: 'early_cancelled', reason, ms: elapsed(s) })
  }
  step(s) {
    let step
    try {
      step = navigation(s.text, this.apps)
    } catch {
      return
    }
    if (
      !step &&
      s.suggested &&
      !s.attempts &&
      norm(s.text).startsWith(s.suggested.prefix) &&
      destination(s.text, this.apps)?.appID === s.suggested.appID
    )
      return s.suggested
    if (!step || step.ambiguousPrefix) return
    if (!s.attempts) return step
    // Only a verified launch may be followed by one more preparatory step.
    const first = s.actions[0]
    if (s.attempts !== 1 || first?.op !== 'open' || first.appID !== step.appID || !step.rest) return
    try {
      const second = navigation(step.rest, this.apps)
      if (second?.op === 'focusSearch') return second
    } catch {}
  }
  partial(e) {
    const s = this.current
    if (!s || !e.text) return
    if (e.flushing) {
      clearTimeout(s.timer)
      s.flushing = true
      return
    }
    if (e.speculative) {
      // The preview may fill in words that were never spoken. Only use it for
      // local preparation and tentative captions. Never arm a dispatch from it.
      s.preview = e.text
      if (this.planner && destination(e.text, this.apps)) this.planner.warm?.()
      return
    }
    if (e.provider === 'volcengine') s.preview = undefined
    s.text = e.text
    if (!s.pending) this.schedule(s)
    if (this.planner && !s.pending && !s.attempts && !s.candidate && !s.prediction) {
      const target = destination(s.text, this.apps)
      if (target) {
        this.planner.warm?.()
        if (target.following >= 3) this.propose(s, target)
      }
    }
  }
  async propose(s, target) {
    const goal = s.text
    s.prediction = new AbortController()
    const signal = AbortSignal.any([s.prediction.signal, AbortSignal.timeout(2400)])
    s.trace({ event: 'early_plan', text: goal, name: target.name, ms: elapsed(s) })
    try {
      const decision = await this.planner.plan({ goal, candidate: target.name, signal })
      if (this.current !== s || signal.aborted || s.attempts || s.pending) return
      s.trace({
        event: 'early_decision',
        name: target.name,
        op: decision.action.op,
        tokens: decision.usage?.total_tokens,
        ms: elapsed(s),
      })
      if (decision.action.op !== 'open') return
      s.suggested = { ...target, prefix: norm(goal) }
      this.schedule(s)
    } catch (error) {
      if (this.current === s)
        s.trace({ event: 'early_skipped', op: 'plan', reason: error.message, ms: elapsed(s) })
    }
  }
  caption(text) {
    const s = this.current
    if (!s) return text
    const draft = s.preview?.startsWith(text) && s.preview.length > text.length ? s.preview + '…' : text
    return s.status ? s.status + ' · ' + draft : draft
  }
  schedule(s) {
    if (this.current !== s || s.flushing || s.probes >= 2) return
    const step = this.step(s)
    if (identity(s.candidate) === identity(step)) return
    clearTimeout(s.timer)
    s.candidate = step
    if (!step) return
    s.trace({ event: 'early_candidate', op: step.op, name: step.name, ms: elapsed(s) })
    s.timer = setTimeout(() => {
      if (this.current !== s || s.candidate !== step) return
      s.candidate = undefined
      s.probes++
      s.pending = this.dispatch(s, step)
        .catch((error) => {
          if (!s.controller.signal.aborted)
            s.trace({ event: 'early_failure', op: step.op, reason: error.message, ms: elapsed(s) })
        })
        .finally(() => {
          s.pending = undefined
          if (this.current === s && step.op === 'open' && s.attempts === 1 && s.actions[0]?.op === 'open')
            this.schedule(s)
        })
    }, this.settleMs)
  }
  async dispatch(s, step) {
    const signal = s.controller.signal
    const { op } = step
    let scene, args
    if (op === 'open') {
      args = { appID: step.appID }
    } else {
      const pinned = await s.scene
      if (this.current !== s) return
      scene = await this.bridge.ask('scene')
      if (this.current !== s) return
      const first = s.actions[0]
      if (
        !scene.token ||
        !this.scope(scene) ||
        (first
          ? scene.pid !== first.pid
          : !pinned || scene.pid !== pinned.pid || scene.token !== pinned.token)
      ) {
        s.trace({ event: 'early_skipped', op, reason: 'scene_changed', ms: elapsed(s) })
        return
      }
      permitted(scene.bundle)
      args = { pid: scene.pid, token: scene.token }
      if (op === 'scroll') args.dy = step.dy
      else if (op !== 'focusSearch') return
    }
    // A manual action, ASR revision or endpoint can arrive while asking for the scene.
    if (this.current !== s || s.flushing || signal.aborted || identity(this.step(s)) !== identity(step))
      return
    if (!s.attempts && this.beforeDispatch() === false) {
      s.trace({ event: 'early_skipped', op, reason: 'awaiting_video', ms: elapsed(s) })
      return
    }
    s.attempts++
    const start = elapsed(s)
    s.trace({ event: 'early_dispatch', op, app: scene?.app, name: step.name, action: args, ms: start })
    const result = await this.bridge.ask(op, args)
    signal.throwIfAborted()
    if (op === 'open') {
      for (let i = 0; i < 24; i++) {
        const front = await this.bridge.ask('front')
        signal.throwIfAborted()
        if (front.pid === result.pid && front.bundle === step.appID && this.scope(front)) {
          scene = front
          break
        }
        await sleep(50, null, { signal })
      }
      if (!scene) throw Error('尚未核实目标应用已到前台')
    } else if (op === 'focusSearch' && result.focused !== true) {
      s.trace({ event: 'early_skipped', op, reason: result.reason, ms: elapsed(s) })
      return
    }
    const action = {
      op,
      app: scene.app,
      pid: scene.pid,
      appID: step.appID,
      name: step.name,
      dy: step.dy,
      alreadyFocused: result.alreadyFocused,
      startedMs: start,
    }
    s.actions.push(action)
    s.trace({ event: 'early_executed', ...action, ms: elapsed(s), beforeFinal: s.ended === undefined })
    if (this.current === s) {
      s.status = op === 'open' ? '已打开 ' + scene.app : op === 'scroll' ? '已滚动' : '搜索框已就绪'
      this.show(this.caption(s.text))
    }
  }
  async finish(goal) {
    const s = this.current
    if (!s) return []
    this.current = undefined
    clearTimeout(s.timer)
    s.prediction?.abort()
    s.ended = elapsed(s)
    if (s.attempts) {
      if (s.pending) await s.pending
      const first = s.actions[0]
      s.trace({
        event: 'early_handoff',
        count: s.actions.length,
        ms: s.ended,
        leadMs: first ? s.ended - first.startedMs : undefined,
        revised: !norm(goal).startsWith(norm(s.text)),
      })
    }
    return s.actions
  }
}
