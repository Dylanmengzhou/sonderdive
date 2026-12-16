import { setTimeout as sleep } from 'node:timers/promises'
import { VisualMemory } from './visual-memory.js'
import { desktopModel, validComputerAction } from './computer-plan.js'
import { Dialog } from './dialog.js'

const ms = (s) => Math.round(performance.now() - s.start)
const status = new Set(['wait', 'done', 'ask', 'blocked', 'recall'])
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
    pace = 28,
    settle = 145,
    retry = 180,
    stall = 35000,
  }) {
    this.planners = [brain, brain.fork?.()].filter(Boolean)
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
      jobs: new Set(),
      memory: new VisualMemory(),
      inputs: [],
      actedOn: new Set(),
      failures: 0,
      context: this.dialog.lines.slice(),
      progress: performance.now(),
      activity: [],
      log: (event) => this.trace({ ...event, ms: ms(s) }, id),
    })
    for (const planner of this.planners) planner.warm?.()
    return s
  }
  revoke(s, why) {
    clearTimeout(s.timer)
    s.timer = undefined
    for (const job of s.jobs) this.dismiss(s, job, why)
  }
  dismiss(s, job, why) {
    s.jobs.delete(job)
    job.controller.abort()
    if (why === 'first_input' || why === 'revised') job.planner.warm?.()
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
    if (!text || (e.speculative && (!text.startsWith(s.stable) || text === s.goal))) return
    if (!e.speculative) {
      this.dropSuspended('new_speech')
      s.stable = text
      s.localHint = e.localHint
    }
    this.update(s, text, !!e.speculative)
  }
  final(text, { provider, allowHistory = true, audiovisual, voiceEndLagMs, voiceEndSample } = {}) {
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
    if (Number.isFinite(voiceEndLagMs)) s.voiceEndMs = ms(s) - voiceEndLagMs
    s.log({
      event: 'speech_final',
      voiceEndSample,
      voiceEndLagMs,
      voiceEndMs: s.voiceEndMs,
      speechLeadMs:
        s.firstDispatchMs == null || s.voiceEndMs == null ? undefined : s.voiceEndMs - s.firstDispatchMs,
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
  update(s, text, speculative = false) {
    s.speculative = speculative
    s.goal = text
    s.version++
    s.progress = performance.now()
    for (const job of s.jobs) {
      // Keep a matching, already posted gesture intact when the final merely
      // extends the prefix. Cancel genuine replacements immediately.
      // A shorter cloud prefix is common while the local recognizer is ahead.
      // Keep that prediction warm, but never let it drive input before support.
      if (!s.final && !job.posted && job.goal.startsWith(text) && text !== job.goal) continue
      if (!text.startsWith(job.goal) || (s.final && text !== job.goal && !job.posted))
        this.dismiss(s, job, 'revised')
      else job.resume?.resolve()
    }
    if (s.final) {
      clearTimeout(s.timer)
      s.timer = undefined
    }
    this.wake(s, s.final ? 0 : this.pace)
  }
  available(s) {
    const jobs = [...s.jobs]
    if (
      this.current !== s ||
      s.flushing ||
      !s.goal ||
      jobs.some((j) => j.goal === s.goal || j.posted || j.seen)
    )
      return
    if (
      jobs.length &&
      (s.final ||
        s.acted ||
        !jobs[0].frame ||
        (s.speculative && !s.stable) ||
        jobs.some((j) => j.goal.startsWith(s.goal)))
    )
      return
    return this.planners.find((p) => !jobs.some((j) => j.planner === p))
  }
  wake(s, delay) {
    if (s.timer || !this.available(s)) return
    s.timer = setTimeout(() => {
      s.timer = undefined
      const planner = this.available(s)
      if (!planner) return
      const sibling = s.jobs.values().next().value
      const job = {
        planner,
        controller: new AbortController(),
        goal: s.goal,
        partial: !s.final,
        version: s.version,
        turn: ++s.round,
        posted: 0,
        seen: 0,
        sharedFrame: sibling?.frame,
      }
      s.jobs.add(job)
      this.run(s, job)
    }, delay)
  }
  active(s, job) {
    return this.current === s && s.jobs.has(job) && !job.controller.signal.aborted
  }
  finish(s, kind, text) {
    if (this.current !== s) return
    this.current = undefined
    clearTimeout(s.timer)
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
    const report = s.memory.observe(frame, s.inputs.splice(0), job.turn)
    if (s.last) {
      if (s.acted && (report.progress ?? report.changed)) s.progress = performance.now()
      const outcome = {
        observed: true,
        changed: report.changed,
        app: frame.app,
        returnedTo: report.feedback?.returnedTo,
        pathCoverage: report.feedback?.pathCoverage,
      }
      s.log({ event: 'observation', ...outcome, ...report.feedback, turn: job.turn })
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
    while (this.active(s, job) && !s.stable.startsWith(job.goal)) {
      job.resume = Promise.withResolvers()
      await job.resume.promise
    }
    if (!this.active(s, job) || job.stop) return
    if (index && job.goal !== s.goal) {
      job.stop = true
      return
    }
    // An expanding transcript can disambiguate a truncated word while the old
    // request is still generating. Give one already running, better-supported
    // proposal priority. Never chain these deferrals on continuous speech.
    if (!index && job.partial && !job.preferred) {
      const newer = [...s.jobs].find(
        (j) => j.turn > job.turn && j.goal.startsWith(job.goal) && s.stable.startsWith(j.goal) && !j.status,
      )
      if (newer) {
        newer.preferred = true
        this.dismiss(s, job, 'fresher_prefix')
        return
      }
    }
    // Concurrent predictions can read the same screen, but exactly one can
    // commit. Disarm its peer before the first event leaves this process.
    for (const other of s.jobs) if (other !== job) this.dismiss(s, other, 'first_input')
    if (!index && s.memory.repeatsInput(action)) {
      throw Error('重复操作已经两次回到相同画面。请换一种方式，或说明无法继续的原因。')
    }
    if (
      !index &&
      job.assessment &&
      s.memory.feedback?.needsChange &&
      s.memory.returns >= 2 &&
      job.assessment.approach === 'advance'
    ) {
      throw Error('画面已多次恢复原样。请改变方法，恢复效果更好的版本，或核对后结束。')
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
    s.inputs.push(action)
    s.acted = true
    if (duringSpeech) {
      s.initial ??= frame
      s.actedOn.add(job.goal)
    }
    s.firstDispatchMs ??= ms(s)
    const inputPace = s.memory.pace
    s.log({
      event: 'dispatch',
      ...meta,
      action,
      inputPace,
      speechLeadMs: s.voiceEndMs == null ? undefined : s.voiceEndMs - ms(s),
    })
    job.posting = true
    job.posted++
    let result
    try {
      result = await this.bridge.ask('computer', { pid, displayID, width, height, action, inputPace })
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
      const frame = (job.frame = job.sharedFrame ?? (await this.observe(s, job)))
      if (s.version !== job.version && !s.final) this.wake(s, this.pace)
      if (!this.active(s, job)) return
      if (s.final && performance.now() - s.progress > this.stall) {
        this.finish(s, 'failed', '持续没有观察到进展，请检查当前画面')
        return
      }
      const { jpeg: image, width, height, app, seq, cursor } = frame
      const meta = {
        turn: job.turn,
        app,
        seq,
        width,
        height,
        partial: job.partial,
        model: desktopModel,
        overlap: !!job.sharedFrame,
      }
      const visual = job.partial ? undefined : s.memory.evidence()
      s.log({
        event: job.partial ? 'live_plan' : 'model_input',
        ...meta,
        image,
        text: job.goal,
        localHint: job.partial ? s.localHint : undefined,
      })
      const superseded = [...s.actedOn].filter((text) => !job.goal.startsWith(text))
      const baseline = s.initial
      const initial =
        superseded.length &&
        !job.partial &&
        baseline?.pid === frame.pid &&
        baseline.displayID === frame.displayID &&
        baseline.token === frame.token
          ? baseline.jpeg
          : undefined
      if (superseded.length && !job.partial)
        s.log({ event: 'reconcile', turn: job.turn, superseded, hasBaseline: !!initial })
      const reply = await job.planner.plan({
        visual,
        localHint: s.localHint,
        supersededSpeech: superseded.length ? superseded : undefined,
        initial,
        onAssessment: (assessment) => {
          if (!this.active(s, job)) return
          job.assessment = assessment
          const bestTurn = s.memory.assess(assessment)
          s.log({ event: 'visual_assessment', turn: job.turn, bestTurn, ...assessment })
          s.history.push({ turn: job.turn, bestTurn, ...assessment })
        },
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
        actualModel: reply.model,
        tokens: reply.usage?.total_tokens,
        incomplete: reply.incomplete,
      })
      if (job.error) throw job.error
      if (!job.seen) throw Error('没有收到动作')
      if (reply.incomplete) {
        s.history.push({ incomplete: reply.reason, dispatched: job.posted })
        s.log({ event: 'retry_decision', reason: reply.reason, posted: job.posted })
      }
      if (job.status?.op === 'done' && job.assessment?.alignment === 'unintended') {
        throw Error('仍有未处理的误操作。请先修正，或说明不能继续的原因。')
      }
      s.failures = 0
      if (job.posted) {
        // A failed speculative continuation must yield to new speech rather
        // than send the same inputs while waiting for a final correction.
        if (!job.partial || s.version !== job.version || !s.memory.feedback?.needsChange)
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
        s.jobs.delete(job)
        if (delay !== undefined) this.wake(s, delay)
      }
    }
  }
}
