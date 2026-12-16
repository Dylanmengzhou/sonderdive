import { setTimeout as sleep } from 'node:timers/promises'
import { validComputerAction } from './computer-plan.js'
import { Dialog } from './dialog.js'

const ms = (s) => Math.round(performance.now() - s.start)
const status = new Set(['wait', 'done', 'ask', 'blocked', 'recall'])
const sameDisplay = (a, b) =>
  a.pid === b.pid && a.displayID === b.displayID && a.width === b.width && a.height === b.height
const sameImage = (a, b) => sameDisplay(a, b) && a.jpeg === b.jpeg
const reason = (error) => error?.message || '电脑操作中断'

// A screenful of input is evidence of dispatch, not evidence of success.
// Keep the full audit on disk and short receipts in conversational memory.
function receipt(a) {
  if (a.op !== 'drag') return { ...a }
  return { op: a.op, from: a.points[0], to: a.points.at(-1), samples: a.points.length }
}

// The same planner and the same input lane own a turn from first voice
// hypothesis through final verification. No tool selection or confirmation loop.
export class ComputerLoop {
  current
  suspended
  lane = Promise.resolve()
  constructor({
    bridge,
    brain,
    dialog = new Dialog(),
    trace = () => {},
    show = () => {},
    pace = 65,
    settle = 145,
    retry = 180,
    stall = 35000,
  }) {
    Object.assign(this, { bridge, brain, dialog, trace, show, pace, settle, retry, stall })
  }
  begin(id) {
    // Noise can wake VAD while an earlier goal is running. Suspend it until we
    // have words, and resume on empty audio without replaying completed input.
    if (this.current?.final) {
      this.suspended = this.current
      this.revoke(this.current, 'voice_onset')
    } else if (this.current) this.cancel('new_speech')
    const s = (this.current = {
      id,
      start: performance.now(),
      goal: '',
      stable: '',
      final: false,
      version: 0,
      round: 0,
      history: [],
      failures: 0,
      context: this.dialog.lines.slice(),
      progress: performance.now(),
      activity: [],
      log: (event) => this.trace({ ...event, ms: ms(s) }, id),
    })
    this.brain.warm?.()
    return s
  }
  revoke(s, why) {
    clearTimeout(s.timer)
    s.timer = undefined
    const job = s.job
    if (!job) return
    s.job = undefined
    job.controller.abort()
    job.resume?.resolve()
    if (job.posting) this.bridge.send({ op: 'cancelComputer' })
    s.log({ event: 'stream_cancelled', reason: why, turn: job.turn, posted: job.posted })
  }
  dropSuspended(why) {
    const old = this.suspended
    if (!old) return
    this.suspended = undefined
    old.log({ event: 'interrupted', reason: why })
    this.dialog.finish('interrupted', why)
    if (this.current) this.current.context = this.dialog.lines.slice()
  }
  cancel(why) {
    const s = this.current
    this.dropSuspended(why)
    if (!s) return
    this.revoke(s, why)
    this.current = undefined
    s.log({ event: 'interrupted', reason: why })
    if (s.final) this.dialog.finish('interrupted', why)
    else if (s.activity.length) {
      // Keep interrupted, already-issued effects available to the next turn.
      this.dialog.input(s.stable)
      this.dialog.lines.at(-1).activity = s.activity
      this.dialog.finish('interrupted', why)
    }
  }
  empty() {
    const old = this.suspended
    this.suspended = undefined
    const spoken = !!this.current?.activity.length
    this.cancel('empty_audio')
    if (old && !spoken) {
      this.current = old
      old.progress = performance.now()
      this.wake(old, 0)
    }
  }
  partial(e) {
    const s = this.current
    if (!s || s.final) return
    if (e.flushing) {
      s.flushing = true
      return
    }
    const text = e.text?.trim()
    if (!text || (e.speculative && s.stable)) return
    if (!e.speculative) {
      this.dropSuspended('new_speech')
      s.stable = text
    }
    this.update(s, text)
  }
  final(text, { provider, allowHistory = true, audiovisual } = {}) {
    const s = this.current
    if (!s || s.final) return
    if (!text.trim()) return this.empty()
    this.dropSuspended('new_speech')
    s.final = true
    s.flushing = false
    s.stable = text.trim()
    const spoken = allowHistory ? this.dialog.rememberSpeech(s.stable) : undefined
    s.context = this.dialog.input(s.stable, spoken)
    s.line = this.dialog.lines.at(-1)
    s.line.activity = s.activity
    s.log({
      event: 'speech_final',
      text: s.stable,
      provider,
      early: s.activity.length,
      firstDispatchMs: s.firstDispatchMs,
      leadMs: s.firstDispatchMs == null ? undefined : ms(s) - s.firstDispatchMs,
    })
    s.log({ event: 'utterance', text: s.stable, contextTurns: this.dialog.turns - 1, provider })
    if (audiovisual)
      Promise.resolve(audiovisual).then(
        (value) => {
          if (this.current === s) s.audiovisual = value
        },
        () => {},
      )
    this.show('Terra · ' + s.stable)
    this.update(s, s.stable)
  }
  update(s, text) {
    const job = s.job
    s.goal = text
    s.version++
    s.progress = performance.now()
    // Revision is a transcript relationship, never a grammar for user intent.
    // Do not starve the first streamed action on each additional word.
    if (job && (!text.startsWith(job.goal) || (s.final && text !== job.goal))) this.revoke(s, 'revised')
    else job?.resume?.resolve()
    this.wake(s, s.final ? 0 : this.pace)
  }
  wake(s, delay) {
    if (this.current !== s || s.job || s.timer || !s.goal || s.flushing) return
    s.timer = setTimeout(() => {
      s.timer = undefined
      if (this.current !== s || s.flushing || s.job) return
      const job = (s.job = {
        controller: new AbortController(),
        goal: s.goal,
        partial: !s.final,
        version: s.version,
        turn: ++s.round,
        posted: 0,
        seen: 0,
      })
      this.run(s, job)
    }, delay)
  }
  active(s, job) {
    return this.current === s && s.job === job && !job.controller.signal.aborted
  }
  finish(s, kind, text) {
    if (this.current !== s) return
    this.current = undefined
    if (kind === 'ask') this.dialog.ask(text)
    else this.dialog.finish(kind, text)
    if (kind === 'failed') s.log({ event: 'command_failed', reason: text })
    else s.log({ event: 'end', state: kind, result: text })
    this.show((kind === 'ask' ? '请补充 · ' : kind === 'failed' ? '已停下 · ' : '') + text)
  }
  async observe(s, job) {
    const frame = await this.bridge.ask('computerFrame')
    job.controller.signal.throwIfAborted()
    if (!frame?.jpeg || !frame.displayID || !frame.pid || !(frame.width > 0) || !(frame.height > 0))
      throw Error('没有收到可用的桌面画面')
    if (s.last) {
      const changed = !sameImage(frame, s.last)
      if (changed && s.acted) s.progress = performance.now()
      const outcome = { observed: true, changed, app: frame.app }
      s.log({ event: 'observation', ...outcome, turn: job.turn })
      if (s.acted) s.history.push(outcome)
    }
    s.acted = false
    s.last = frame
    return frame
  }
  async dispatch(s, job, action, index) {
    // Native key and pointer delivery completes before the app has applied
    // focus changes. Yield to the UI before posting the next event in a batch.
    if (job.lastFocus && !job.stop && this.active(s, job)) {
      const remaining = job.lastFocus + this.settle - performance.now()
      if (remaining > 0) await sleep(remaining, undefined, { signal: job.controller.signal })
    }
    // Local hypotheses may start inference while the cloud is catching up.
    // They can never drive input until a primary transcript backs the prefix.
    while (this.active(s, job) && (!s.stable.startsWith(job.goal) || s.flushing)) {
      job.resume = Promise.withResolvers()
      await job.resume.promise
    }
    if (!this.active(s, job) || job.stop) return
    if (index && job.goal !== s.goal) {
      job.stop = true
      return
    }
    const frame = job.frame
    const { app, pid, displayID, width, height } = frame
    const duringSpeech = !s.final
    const meta = { turn: job.turn, index, app, op: action.op, duringSpeech }
    const record = { ...receipt(action), app, dispatched: true, duringSpeech }
    // Write ahead of native I/O. Even if voice changes during a drag the
    // following plan sees the attempted action and must inspect its effect.
    const line = { kind: 'dispatched', ...record }
    s.activity.push(line)
    s.history.push(record)
    s.acted = true
    s.firstDispatchMs ??= ms(s)
    s.log({ event: 'dispatch', ...meta, action })
    job.posting = true
    job.posted++
    let result
    try {
      result = await this.bridge.ask('computer', { pid, displayID, width, height, action })
      if (!result?.ok) throw Error(result?.reason || '系统未完成输入')
      if (['key', 'click', 'right', 'double', 'type'].includes(action.op)) job.lastFocus = performance.now()
      s.log({ event: 'native_return', ...meta, events: result.events })
      s.log({ event: duringSpeech ? 'live_executed' : 'executed', ...meta, action, beforeFinal: !s.final })
    } catch (error) {
      const problem = { error: reason(error), posted: result?.posted ?? 'unknown' }
      Object.assign(record, problem)
      Object.assign(line, { kind: 'failed', reason: problem.error })
      if (!result) this.bridge.send({ op: 'cancelComputer' })
      if (error.unknownResult) job.unknownResult = true
      s.log({ event: 'input_interrupted', ...meta, ...problem })
      throw error
    } finally {
      job.posting = false
    }
  }
  async run(s, job) {
    const signal = job.controller.signal
    let queue = Promise.resolve()
    let delay
    const accept = (action, index = job.seen) => {
      if (!this.active(s, job) || job.stop || index < job.seen) return
      if (index !== job.seen || !validComputerAction(action, job.frame.width, job.frame.height))
        throw Error('动作数据不完整，重新观察')
      job.seen++
      s.log({ event: 'decision', turn: job.turn, op: action.op, index, action, partial: job.partial })
      if (status.has(action.op)) {
        job.status = action
        return
      }
      // Only this lane can write to the computer. The model can keep streaming
      // the rest of the batch and speech may invalidate queued input meanwhile.
      queue = this.lane = this.lane
        .then(() => this.dispatch(s, job, action, index))
        .catch((error) => {
          job.error = error
          job.stop = true
        })
    }
    try {
      await this.lane
      if (!this.active(s, job)) return
      const frame = (job.frame = await this.observe(s, job))
      if (!this.active(s, job)) return
      if (s.final && performance.now() - s.progress > this.stall) {
        this.finish(s, 'failed', '持续没有观察到进展，请检查当前画面')
        return
      }
      const { jpeg: image, width, height, app, seq, cursor } = frame
      const meta = { turn: job.turn, app, seq, width, height, partial: job.partial }
      s.log({ event: job.partial ? 'live_plan' : 'model_input', ...meta, image, text: job.goal })
      const reply = await this.brain.plan({
        computer: true,
        goal: job.goal,
        partial: job.partial,
        context: s.context,
        history: s.history.slice(-40),
        audiovisual: s.audiovisual,
        image,
        width,
        height,
        app,
        cursor,
        signal,
        onAction: accept,
      })
      if (!this.active(s, job)) return
      const actions = reply.actions ?? (reply.action ? [reply.action] : [])
      actions.forEach(accept)
      await queue
      if (!this.active(s, job)) return
      s.log({
        event: 'stream_end',
        ...meta,
        count: job.seen,
        tokens: reply.usage?.total_tokens,
        incomplete: reply.incomplete,
      })
      if (job.error) throw job.error
      if (!job.seen) throw Error('没有收到动作')
      if (reply.incomplete) {
        s.history.push({ incomplete: reply.reason, dispatched: job.posted })
        s.log({ event: 'retry_decision', reason: reply.reason, posted: job.posted })
      }
      s.failures = 0
      if (job.posted) {
        delay = this.settle
      } else if (s.version !== job.version) {
        delay = 0
      } else if (job.status) {
        const { op, text, index } = job.status
        if (op === 'recall') {
          const entry = s.context[index]
          s.history.push({ op, index, entry: entry ?? null })
          delay = 0
        } else if (!job.partial) {
          if (op === 'wait') delay = this.retry
          else this.finish(s, op, text)
        }
      }
    } catch (error) {
      // Never retry the old batch. Preserve any native receipt, refresh the
      // display and ask for the remaining work with the error as evidence.
      await queue
      if (!this.active(s, job)) return
      const message = reason(error)
      const failure = { error: message, dispatched: job.posted }
      s.history.push(failure)
      s.log({ event: 'retry_decision', turn: job.turn, ...failure })
      if (job.unknownResult) {
        if (s.final) this.finish(s, 'failed', '电脑输入超时，未能核实这一步，已停止重发')
        else this.cancel('unknown_result')
      } else if (job.partial) {
        if (s.version !== job.version) delay = 0
      } else if (++s.failures <= 2) delay = s.failures * this.retry
      else this.finish(s, 'failed', message)
    } finally {
      if (this.active(s, job)) {
        s.job = undefined
        if (delay !== undefined) this.wake(s, delay)
      }
    }
  }
}
