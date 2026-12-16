import { setTimeout as sleep } from 'node:timers/promises'
import { validate } from './brain.js'
import { permitted, lookup, norm } from './navigation.js'
import { unreadable } from './frames.js'

const elapsed = (state) => Math.round(performance.now() - state.start)

// Use the evolving transcript and the actual foreground video. A stable
// utterance may authorize preparation only. The final turn gets receipts for
// real effects, never a speculative plan or permission to commit later steps.
export class LivePlanner {
  constructor({
    bridge,
    frames,
    planner,
    desktop,
    apps,
    trace,
    show,
    available = () => true,
    scope = () => true,
    beforeDispatch = () => true,
    context = () => [],
    settleMs = 105,
  }) {
    Object.assign(this, {
      bridge,
      frames,
      planner,
      desktop,
      apps,
      trace,
      show,
      available,
      scope,
      beforeDispatch,
      context,
      settleMs,
    })
  }
  begin(request) {
    this.cancel('onset')
    this.state = {
      trace: (e) => this.trace(e, request),
      start: performance.now(),
      anchor: this.bridge.ask('scene').catch(() => null),
      text: '',
      issued: '',
      count: 0,
      controller: new AbortController(),
      actions: [],
    }
  }
  cancel(reason) {
    const s = this.state
    if (!s) return
    this.state = undefined
    clearTimeout(s.timer)
    s.controller.abort()
    if (s.count) s.trace({ event: 'live_cancelled', reason, ms: elapsed(s) })
  }
  partial(e) {
    const s = this.state
    if (!s || s.flushing || e.speculative) return
    if (e.flushing) {
      clearTimeout(s.timer)
      s.flushing = true
      s.probe?.abort()
      return
    }
    if (!e.text?.trim()) return
    s.text = e.text.trim()
    if (s.issued && !norm(s.text).startsWith(norm(s.issued))) s.probe?.abort()
    this.schedule(s)
  }
  schedule(s) {
    if (
      this.state !== s ||
      s.flushing ||
      s.pending ||
      s.timer ||
      s.dispatched ||
      s.text.length < 5 ||
      s.issued === s.text ||
      s.count >= 5 ||
      !this.available()
    )
      return
    s.timer = setTimeout(() => {
      s.timer = undefined
      if (this.state !== s || !this.available() || s.flushing) return
      s.pending = this.plan(s)
        .catch((error) => {
          if (!s.controller.signal.aborted && !s.probe?.signal.aborted)
            s.trace({ event: 'live_skipped', reason: error.message, ms: elapsed(s) })
        })
        .finally(() => {
          s.pending = undefined
          this.schedule(s)
        })
    }, this.settleMs)
  }
  async plan(s) {
    const goal = (s.issued = s.text)
    s.count++
    const probe = (s.probe = new AbortController())
    const signal = AbortSignal.any([s.controller.signal, probe.signal, AbortSignal.timeout(2600)])
    const anchor = await s.anchor
    if (!anchor?.token || !this.scope(anchor)) return
    permitted(anchor.bundle ?? '')
    const frame = this.frames.latest(anchor.pid, anchor.token) ?? (await this.frames.refresh())
    if (
      !frame ||
      frame.pid !== anchor.pid ||
      frame.token !== anchor.token ||
      !this.scope(frame) ||
      unreadable(frame) ||
      signal.aborted ||
      !this.available()
    )
      return
    const { app, width, height, seq, jpeg: image } = frame
    s.trace({ event: 'live_plan', text: goal, app, seq, width, height, image, ms: elapsed(s) })
    let sawAction = false
    const onAction = (action, index = 0) => {
      if (index || sawAction || signal.aborted || this.state !== s) return
      sawAction = true
      s.trace({ event: 'live_action', action, op: action.op, ms: elapsed(s) })
      if (
        !validate(action, width, height) ||
        action.review ||
        !['focusSearch', 'scroll', 'open', 'ready'].includes(action.op)
      )
        return
      const task = action.op === 'ready' ? this.act(s, frame, goal) : this.execute(s, action, frame, signal)
      s.task = task.catch((error) => {
        if (!s.controller.signal.aborted)
          s.trace({ event: 'live_skipped', reason: error.message, ms: elapsed(s) })
      })
    }
    try {
      const reply = await this.planner.plan({
        goal,
        context: this.context(),
        history: [],
        partial: true,
        batch: true,
        onAction,
        signal,
        app,
        width,
        height,
        image,
        pid: frame.pid,
        token: frame.token,
      })
      if (!sawAction && reply.action) onAction(reply.action)
    } finally {
      await s.task
    }
  }
  async act(s, frame, goal) {
    if (
      !this.desktop ||
      !this.available() ||
      this.state !== s ||
      s.controller.signal.aborted ||
      s.flushing ||
      s.dispatched ||
      !norm(s.text).startsWith(norm(goal))
    )
      return
    const signal = AbortSignal.any([s.controller.signal, s.probe.signal, AbortSignal.timeout(5600)])
    const trace = (event) => s.trace({ ...event, phase: 'during_speech', speechMs: elapsed(s) })
    const preview = {
      pid: frame.pid,
      token: frame.token,
      reserve: (a) => {
        if (
          this.state !== s ||
          !this.available() ||
          signal.aborted ||
          s.flushing ||
          s.dispatched ||
          !norm(s.text).startsWith(norm(goal)) ||
          this.beforeDispatch(a) === false
        )
          return false
        s.dispatched = true
        s.startedMs = elapsed(s)
        return true
      },
      ack: (a) => {
        const receipt = { ...a, pid: frame.pid, app: frame.app, startedMs: s.startedMs }
        s.actions.push(receipt)
        s.trace({ event: 'live_executed', ...receipt, ms: elapsed(s), beforeFinal: this.state === s })
      },
    }
    trace({ event: 'intent_ready', text: goal, seq: frame.seq })
    await this.desktop.run(goal, signal, { preview, context: this.context(), trace })
  }
  async execute(s, a, frame, signal) {
    const { op } = a
    let scene = await this.bridge.ask('scene')
    const latest = this.frames.latest(frame.pid, frame.token)
    if (
      !latest ||
      latest.revision !== frame.revision ||
      !this.scope(scene) ||
      scene.pid !== frame.pid ||
      scene.token !== frame.token ||
      unreadable(latest)
    )
      return
    let args = { pid: scene.pid, token: scene.token }
    if (op === 'open') {
      const appID = lookup(this.apps, a.name)
      if (!appID || !norm(s.issued).includes(norm(a.name))) return
      args = { appID }
    }
    if (op === 'scroll') args.dy = a.dy
    if (
      this.state !== s ||
      signal.aborted ||
      s.flushing ||
      s.dispatched ||
      !this.available() ||
      !norm(s.text).startsWith(norm(s.issued)) ||
      this.beforeDispatch(a) === false
    )
      return
    s.dispatched = true
    const startedMs = elapsed(s)
    s.trace({ event: 'live_dispatch', op, action: args, ms: startedMs })
    const result = await this.bridge.ask(op, args)
    // A physical dispatch survives the endpoint. Wait for its receipt, but
    // never initiate another action after finish() has closed admission.
    const active = s.controller.signal
    active.throwIfAborted()
    if (op === 'open') {
      scene = null
      for (let i = 0; i < 24; i++) {
        const front = await this.bridge.ask('front')
        if (front.pid === result.pid && front.bundle === args.appID && this.scope(front)) {
          scene = front
          break
        }
        await sleep(50, null, { signal: active })
      }
      if (!scene) throw Error('应用前台未核实')
    }
    if (op === 'focusSearch' && result.focused !== true) throw Error(result.reason ?? '焦点未核实')
    active.throwIfAborted()
    const receipt = {
      op,
      pid: scene.pid,
      app: scene.app,
      appID: args.appID,
      name: a.name,
      dy: a.dy,
      alreadyFocused: result.alreadyFocused,
      startedMs,
    }
    s.actions.push(receipt)
    s.trace({ event: 'live_executed', ...receipt, ms: elapsed(s), beforeFinal: this.state === s })
    if (this.state === s)
      this.show(op === 'focusSearch' ? '搜索框已就绪' : op === 'scroll' ? '已滚动' : '已打开 ' + scene.app)
  }
  async finish(goal) {
    const s = this.state
    if (!s) return []
    this.state = undefined
    clearTimeout(s.timer)
    s.probe?.abort()
    const end = elapsed(s)
    if (s.dispatched) await s.task
    if (s.count)
      s.trace({
        event: 'live_handoff',
        ms: end,
        count: s.actions.length,
        leadMs: s.actions.length ? end - s.actions[0].startedMs : undefined,
        revised: !norm(goal).startsWith(norm(s.issued)),
      })
    return s.actions
  }
}
