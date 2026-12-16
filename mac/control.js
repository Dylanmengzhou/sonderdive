import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { dispatchStream } from './dispatch.js'
import { unreadable } from './frames.js'
import { validate } from './brain.js'

import { lookup, norm, permitted, navigation } from './navigation.js'
export { lookup } from './navigation.js'

const keys = new Map(
  Object.entries({
    复制: 'cmd+c',
    粘贴: 'cmd+v',
    撤销: 'cmd+z',
    全选: 'cmd+a',
    新建标签页: 'cmd+t',
    新建窗口: 'cmd+n',
    查找: 'cmd+f',
    地址栏: 'cmd+l',
    回车: 'enter',
    按回车: 'enter',
    空格: 'space',
    退格: 'backspace',
    按下退出键: 'esc',
    下一个输入框: 'tab',
  }),
)
export const stopWords = new Set(['停止', '停', '停下', '取消', '暂停', '不用了', 'stop', '停止操作'])
export function localAction(raw, apps) {
  const text = raw.trim()
  const clean = norm(text)
  if (stopWords.has(clean)) return { op: 'stop' }
  const step = navigation(clean, apps)
  if (step?.complete && step.op === 'open') return { op: 'open', appID: step.appID }
  if (step?.complete && step.op === 'scroll') return { op: 'scroll', dy: step.dy }
  if (keys.has(clean)) return { op: 'key', key: keys.get(clean) }
  for (const verb of ['输入文字', '输入', '听写', '键入', 'type ']) {
    if (text.toLowerCase().startsWith(verb) && text.slice(verb.length).trim()) {
      return { op: 'type', text: text.slice(verb.length).trim() }
    }
  }
  for (const verb of ['点击', '点一下', '按一下', 'click']) {
    if (clean.startsWith(verb) && clean.length > verb.length)
      return { op: 'label', text: clean.slice(verb.length) }
  }
}

const fingerprint = (image) => createHash('sha256').update(image).digest('hex').slice(0, 14)
// Bind literal input to an exact span in the current user-provided text.
// New text must not be silently inserted, even if a later step could fix it.
export function isGroundedInput(text, goal) {
  return (
    typeof text === 'string' && text.length > 0 && goal.normalize('NFC').includes(text.normalize('NFC'))
  )
}
export class Control {
  constructor({ bridge, brain, apps, show, review, frames, risk, log, scope = () => true }) {
    Object.assign(this, { bridge, brain, apps, show, review, frames, risk, log, scope })
  }
  async waitForApp(pid, ask, signal, requireWindow) {
    for (let n = 0; n < 25; n++) {
      try {
        const current = await ask(requireWindow ? 'scene' : 'front')
        if (current.pid === pid) return
      } catch {
        signal.throwIfAborted()
      }
      await delay(100, undefined, { signal })
    }
    throw Error('应用已启动但还未就绪，请检查前台窗口')
  }
  async run(
    goal,
    signal,
    {
      preview,
      context = [],
      early = [],
      audiovisual,
      getAudiovisual,
      wait,
      onQuestion,
      record = () => {},
      outcome = () => {},
      trace = this.log,
    } = {},
  ) {
    const remember = (entry) => {
      if (!signal.aborted) record(entry)
    }
    const report = (kind, text) => {
      if (!signal.aborted) outcome(kind, text)
    }
    const answering = context.at(-1)?.role === 'assistant' && !context.at(-1).kind
    const started = performance.now()
    const elapsed = () => Math.round(performance.now() - started)
    let admission = signal,
      dispatchInfo = {}
    const ask = async (op, args) => {
      if (wait) await wait(admission)
      admission.throwIfAborted()
      const dispatched = ['click', 'double', 'type', 'key', 'label', 'scroll', 'open'].includes(op)
      if (dispatched && preview) {
        if (args.pid !== preview.pid || args.token !== preview.token || !preview.reserve(args))
          throw Error('提前操作已失效')
        args = { ...args, duringSpeech: true }
      }
      if (dispatched) trace({ event: 'dispatch', ...dispatchInfo, op, action: args, ms: elapsed() })
      const result = await this.bridge.ask(op, args)
      if (dispatched && preview) preview.ack({ op, key: args.key, x: args.x, y: args.y, dy: args.dy })
      if (dispatched)
        trace({
          event: 'native_return',
          ...dispatchInfo,
          op,
          app: result.app,
          pressed: result.pressed,
          ms: elapsed(),
        })
      signal.throwIfAborted()
      return result
    }
    const capture = async (pid, params = {}) => {
      for (let n = 0; n < 5; n++) {
        try {
          const frame = await ask('snapshot', { ...params, pid })
          if (!unreadable(frame)) return frame
          trace({ event: 'unreadable_frame', attempt: n + 1, app: frame.app, quality: frame.frameQuality })
          if (n >= 2) throw Error('窗口画面持续空白或透明，无法核对内容。请检查窗口是否可见')
          await delay(155, undefined, { signal: admission })
        } catch (error) {
          signal.throwIfAborted()
          if (
            n === 4 ||
            !['窗口已变化', '当前应用没有可操作窗口', '无法捕获前台窗口'].includes(error.message)
          )
            throw error
          trace({ event: 'retry_snapshot', attempt: n + 1 })
          await delay(130, undefined, { signal })
        }
      }
    }
    const ensure = (front) => {
      permitted(front.bundle)
      if (!this.scope(front)) throw Error('已离开允许的窗口')
    }
    const confirm = async (frame, action, preview, turn) => {
      const { op, x, y } = action
      trace({ event: 'review_required', turn, op, frame: fingerprint(frame.image), image: frame.image })
      const receipt = await this.review(frame.app + ' · ' + preview, admission)
      const info = { turn, op, reviewId: receipt?.reviewId, source: receipt?.source }
      trace({ event: 'review_accepted', ...info })
      const check = await ask('snapshot', {
        pid: frame.pid,
        token: frame.token,
        originalID: frame.snapshotID,
        reviewCheck: true,
        x,
        y,
      })
      const verified =
        !unreadable(check) &&
        check.pid === frame.pid &&
        check.token === frame.token &&
        check.stable === true
      trace({
        event: verified ? 'review_verified' : 'stale',
        ...info,
        reason: check.reason ?? (verified ? 'match' : 'unverified'),
        attempts: check.attempts,
        frame: check.image && fingerprint(check.image),
        image: check.image,
        ms: elapsed(),
      })
      if (!verified) throw Error('无法核对原窗口、焦点或内容，这一步未执行。请检查后重试')
      ensure(check)
    }
    const shortcut = answering || preview ? null : localAction(goal, this.apps)
    // In a conversation, a request to enter text may refer to a prior result.
    // A label can refer to a sensitive button. In AV mode resolve it
    // against the current window, including the normal review decision.
    const action =
      (context.length && shortcut?.op === 'type') ||
      ((audiovisual || getAudiovisual) && shortcut?.op === 'label')
        ? null
        : shortcut
    if (action?.op === 'stop') return '已停止'
    const history = early.map(({ op, app, name, dy, key, x, y }) => {
      remember({ kind: op === 'open' ? 'foreground' : 'dispatched', app, op, name, key })
      return { op, app, name, dy, key, x, y, status: 'executed_during_speech' }
    })
    const first = early[0]
    if (first) {
      const front = await ask('front')
      ensure(front)
      if (front.pid !== first.pid) throw Error('提前操作后前台已切换，请检查窗口')
      if (
        action?.op === first.op &&
        ((first.op === 'open' && first.appID === action.appID) ||
          (first.op === 'scroll' && first.dy === action.dy) ||
          (first.op === 'key' && first.key === action.key))
      ) {
        const text =
          first.op === 'open' ? '已打开 ' + front.app : first.op === 'scroll' ? '已滚动' : '已按键'
        trace({ event: 'early_reused', op: first.op, app: front.app })
        report('local', text)
        return text
      }
    }
    if (action?.op === 'open') {
      const app = await ask('open', action)
      await this.waitForApp(app.pid, ask, signal, false)
      remember({ kind: 'foreground', app: app.app, op: action.op })
      report('local', '前台应用为 ' + app.app)
      trace({ event: 'local', app: app.app, op: action.op, ms: elapsed() })
      return '已打开 ' + app.app + ' · ' + elapsed() + ' ms'
    }
    const front = await ask('front')
    ensure(front)
    if (action) {
      let token
      if (action.op === 'key' && action.key === 'enter') {
        const frame = await capture(front.pid)
        ensure(frame)
        if (front.pid !== frame.pid) throw Error('前台应用变化，已暂停')
        await confirm(frame, action, '按下回车', 1)
        token = frame.token
      }
      if (action.op === 'type' && !validate({ ...action, review: false }, 0, 0))
        throw Error('请输入单行短文本')
      const result = await ask(action.op, { ...action, pid: front.pid, token })
      if (action.op !== 'label' || result.pressed) {
        remember({ kind: 'dispatched', app: front.app, ...action })
        report('local', '已向 ' + front.app + ' 发出操作，尚未核对画面')
        trace({ event: 'local', app: front.app, action, op: action.op, ms: elapsed() })
        return '本机已操作 · ' + elapsed() + ' ms'
      }
    }
    let retryBudget = 1,
      singleRetry = false
    let reconsidered = false
    const questions = []
    for (let i = context.length - 1; i >= 0; i--) {
      const line = context[i]
      if (line.role === 'assistant') {
        if (line.kind) break
        questions.push(line.text)
      }
    }
    let dispatched = 0,
      invalidations = 0
    const frames = this.frames?.running ? this.frames : undefined
    const observe = async (pid) => {
      let recent = frames?.latest(pid)
      for (let i = 0; i < 2 && recent && !unreadable(recent); i++) {
        try {
          const result = await ask('pinFrame', { pid, token: recent.token, seq: recent.seq })
          if (
            result.pid === pid &&
            result.seq === recent.seq &&
            result.token === recent.token &&
            result.image &&
            !unreadable(result) &&
            result.snapshotID != null
          ) {
            trace({ event: 'stream_frame', seq: recent.seq, ageMs: recent.ageMs, ms: elapsed() })
            return result
          }
        } catch (error) {
          signal.throwIfAborted()
          trace({ event: 'pin_missed', reason: error.message, ms: elapsed() })
        }
        if (i === 0) {
          const latest = await frames.refresh()
          if (latest?.pid !== pid || latest.token !== recent.token || latest.seq === recent.seq) break
          recent = latest
        }
      }
      return capture(pid)
    }
    let previousFrame
    let lastDispatch
    const approvedFrames = new Set()
    let expected = front.pid
    let lastAction,
      repeat = 0
    for (let turn = 1; turn <= (preview ? 2 : 10); turn++) {
      signal.throwIfAborted()
      this.show('Terra · ' + turn + '   ' + goal)
      const current = await ask('front')
      ensure(current)
      if (expected !== current.pid) throw Error('前台应用变化，已暂停')
      let frame = await observe(expected)
      let baseline = frames?.latest(expected, frame.token)
      if (frame.seq && (!baseline || baseline.seq !== frame.seq)) {
        trace({ event: 'stale', reason: 'pin_replaced', turn })
        frame = await capture(expected)
        baseline = frames?.latest(expected, frame.token)
      }
      let response,
        mutated = false
      ensure(frame)
      if (frame.pid !== expected) throw Error('窗口已切换')
      if (preview && (frame.pid !== preview.pid || frame.token !== preview.token || !baseline))
        return 'deferred'
      const digest = fingerprint(frame.image)
      if (lastDispatch) {
        const changed = previousFrame !== digest
        lastDispatch.screenChanged = changed
        remember({ kind: 'observed', app: frame.app, changed })
        trace({ event: 'observation', app: frame.app, turn, changed, frame: digest })
        lastDispatch = undefined
      }
      const evidence = getAudiovisual ? getAudiovisual() : audiovisual
      trace({
        event: 'model_input',
        seq: baseline?.seq,
        audioSamples: evidence?.samples,
        videoFrames: evidence?.frames,
        audioPending: evidence?.pending,
        turn,
        app: frame.app,
        width: frame.width,
        height: frame.height,
        frame: digest,
        image: frame.image,
        history,
        ms: elapsed(),
      })
      const t = performance.now()
      const log = (event) => trace({ turn, ms: elapsed(), ...event })
      const check = async (a, index, work) => {
        if (!validate(a, frame.width, frame.height) || ['focusSearch', 'ready'].includes(a.op))
          throw Error('拒绝无效动作')
        log({
          event: 'decision',
          action: a,
          app: frame.app,
          op: a.op,
          review: a.review,
          frame: digest,
          index,
          modelMs: Math.round(performance.now() - t),
        })
        if (
          preview &&
          (a.review ||
            !this.risk ||
            !(
              ['scroll', 'click'].includes(a.op) ||
              (a.op === 'key' && ['cmd+f', 'cmd+l', 'tab', 'left', 'right', 'up', 'down'].includes(a.key))
            ))
        )
          return 'defer'
        const point = ['click', 'double'].includes(a.op)
        if (!this.risk || !(point || a.op === 'type' || a.op === 'key')) return 'allow'
        // Non-committing navigation has no text or destination payload.
        if (a.op === 'key' && ['cmd+f', 'cmd+l', 'left', 'right', 'up', 'down', 'tab'].includes(a.key)) {
          log({ event: 'risk_verdict', index, op: a.op, verdict: 'allow', source: 'navigation' })
          return 'allow'
        }
        log({ event: 'risk_start', index, op: a.op })
        let verdict
        try {
          verdict = await this.risk.assess({
            goal,
            app: frame.app,
            history: history.slice(),
            riskAction: a,
            image: point || a.op === 'type' ? frame.image : undefined,
            width: frame.width,
            height: frame.height,
            signal: work,
          })
        } catch (error) {
          work.throwIfAborted()
          log({ event: 'risk_unavailable', index, reason: error.message })
        }
        if (!['allow', 'deny'].includes(verdict)) verdict = 'review'
        log({ event: 'risk_verdict', index, op: a.op, verdict })
        return verdict
      }
      const execute = async (a, index, verdict, work) => {
        admission = work
        dispatchInfo = { turn, index }
        if (preview && verdict !== 'allow') return 'deferred'
        if (verdict === 'deny') {
          log({ event: 'risk_denied', index, op: a.op })
          if (history.some((h) => h.error === 'operation_denied')) throw Error('操作未通过安全检查，已暂停')
          history.push({ op: a.op, error: 'operation_denied' })
          return 'replan'
        }
        if (a.op === 'recall') {
          const entry = context[a.index]
          history.push(
            entry ? { op: 'recall', index: a.index, entry } : { op: 'recall', error: 'invalid index' },
          )
          return 'replan'
        }
        const historical = a.op === 'type' && !isGroundedInput(a.text, goal)
        if (
          historical &&
          !context.some(
            (line) => (line.role === 'user' || line.kind === 'done') && isGroundedInput(a.text, line.text),
          )
        ) {
          trace({ event: 'unverified_text', turn })
          if (history.some((item) => item.error === 'input_not_in_utterance'))
            throw Error('输入文字与口述不符，请重新口述要键入的原文')
          history.push({ op: 'type', error: 'input_not_in_utterance' })
          return 'replan'
        }
        if ((await ask('scene')).token !== frame.token) {
          trace({ turn, event: 'scene_changed' })
          return 'replan'
        }
        if (baseline && frames?.latest(expected, frame.token)?.revision !== baseline.revision) {
          log({ event: 'stale', reason: 'stream_changed', index })
          return 'replan'
        }
        const signature = JSON.stringify([digest, a])
        repeat = signature === lastAction ? repeat + 1 : 0
        if (repeat >= 2) throw Error('画面未改变，已停止重复操作')
        lastAction = signature
        if (a.op === 'wait') {
          history.push({ op: 'wait', status: 'awaiting_change' })
          if (frames) await frames.settle(baseline, work, 425)
          else await delay(220, null, { signal: work })
          return 'replan'
        }
        if (a.op === 'ask') {
          const duplicate = questions.some((q) => norm(q) === norm(a.text))
          if (!reconsidered && turn < 10 && (duplicate || questions.length >= 2)) {
            reconsidered = true
            history.push({
              op: 'ask',
              status: 'not_shown',
              question: a.text,
              feedback:
                'Check the answers already provided and previous activity. Proceed if resolved. Otherwise identify specifically what is still missing.',
            })
            trace({ event: 'reconsider_question', turn })
            return 'replan'
          }
          if (duplicate) {
            const text = '还有信息没对上，已暂停。请检查识别文字后补充或纠正目标。'
            report('blocked', text)
            return text
          }
          remember({ kind: 'observed', app: frame.app })
          onQuestion?.(a.text)
          trace({ turn, event: 'awaiting_answer', question: a.text })
          return '请回答 · ' + a.text
        }
        if (a.op === 'done' || a.op === 'blocked') {
          remember({ kind: 'observed', app: frame.app })
          report(a.op, a.text)
          if (a.op === 'blocked') return '未完成 · ' + a.text
          return (previousFrame || early.length ? '模型反馈 · ' : '仅查看，未执行新操作 · ') + a.text
        }
        // An already-completed navigation is a receipt, not a second command.
        if (
          first &&
          !previousFrame &&
          ((a.op === 'open' && first.op === 'open' && lookup(this.apps, a.name) === first.appID) ||
            (a.op === 'scroll' && first.op === 'scroll' && first.dy === a.dy) ||
            (a.op === 'key' && first.op === 'key' && first.key === a.key) ||
            (a.op === 'click' && first.op === 'click' && first.x === a.x && first.y === a.y))
        ) {
          trace({ event: 'early_duplicate', op: a.op, turn })
          if (history.some((h) => h.error === 'already_executed'))
            throw Error('已完成前半句操作，未重复执行')
          history.push({ op: a.op, error: 'already_executed' })
          return 'replan'
        }
        const afterAnswer = history.some((h) => h.op === 'type' && !h.error && (answering || h.fromMemory))
        const review =
          historical ||
          verdict === 'review' ||
          a.review ||
          (afterAnswer && ['click', 'double', 'key'].includes(a.op)) ||
          (a.op === 'key' && ['enter', 'cmd+v'].includes(a.key))
        const approvalKey = JSON.stringify([frame.token, digest, a.op])
        if (approvedFrames.has(approvalKey)) {
          trace({ event: 'review_repeat', turn, op: a.op, frame: digest })
          throw Error('已发出操作，画面没有变化。已停止重复操作，请检查结果')
        }
        if (index && (review || ['click', 'double', 'open'].includes(a.op))) {
          log({ event: 'replan', reason: 'fresh_anchor_required', index })
          return 'replan'
        }
        if (review) {
          if (preview) return 'deferred'
          if (wait) await wait(work)
          work.throwIfAborted()
          const label = {
            click: '点击',
            double: '双击',
            open: '打开',
            scroll: '滚动',
            type: '输入',
            key: '按键 ' + a.key,
          }
          const description = historical
            ? '输入此前内容 · ' + a.text
            : label[a.op] + ' · ' + (a.text ?? a.name ?? goal)
          await confirm(frame, a, description, turn)
          approvedFrames.add(approvalKey)
        } else if (a.op === 'click' || a.op === 'double') {
          const check = await capture(expected, { x: a.x, y: a.y, originalID: frame.snapshotID })
          ensure(check)
          if (
            check.pid !== expected ||
            unreadable(check) ||
            check.token !== frame.token ||
            !(check.stable ?? fingerprint(check.image) === digest)
          ) {
            trace({ turn, event: 'stale' })
            return 'replan'
          }
        }
        if (a.op === 'open') {
          const appID = lookup(this.apps, a.name)
          if (!appID) {
            history.push({
              ...a,
              error:
                'No unique installed application with this name. Check other display names or ask the user.',
            })
            remember({ kind: 'failed', op: 'open', name: a.name, reason: 'no_unique_match' })
            trace({ event: 'application_unresolved', name: a.name, turn })
            return 'replan'
          }
          expected = (await ask('open', { appID })).pid
        } else {
          await ask(a.op, { ...a, pid: frame.pid, token: frame.token })
        }
        lastDispatch = { ...a, app: frame.app, fromMemory: historical }
        previousFrame = digest
        history.push(lastDispatch)
        remember({ kind: 'dispatched', app: frame.app, op: a.op, key: a.key, name: a.name, text: a.text })
        trace({ turn, event: 'executed', app: frame.app, action: a, op: a.op, ms: elapsed() })
        mutated = true
        if (preview) return 'prepared'
        if (frames) {
          // Each dispatched action starts its own response clock. Only the last
          // observation gates the next model turn, never the next queue item.
          const issued = elapsed()
          response = frames.settle(baseline, signal).then(
            (update) => {
              const changed = !baseline || !update || update.revision !== baseline.revision
              log({
                event: 'response_observed',
                index,
                seq: update?.seq,
                changed,
                responseMs: elapsed() - issued,
              })
              return update
            },
            () => undefined,
          )
        }
        if (a.op === 'open') await this.waitForApp(expected, ask, work, true)
        dispatched++
        if (dispatched >= 16) throw Error('已达本次操作上限，请检查进度')
        if (!baseline || review || ['open', 'click', 'double'].includes(a.op)) return 'replan'
      }
      const batch = !singleRetry
      singleRetry = false
      try {
        const result = await dispatchStream({
          signal,
          trace: log,
          check,
          execute,
          observe: (invalidate) => {
            if (!baseline) return
            return frames.watch((next) => {
              if (!next || next.token !== frame.token || unreadable(next) || invalidations < 2) {
                if (invalidate()) {
                  if (!mutated) invalidations++
                  log({ event: 'replan_watch', seq: next?.seq, mutated })
                }
              }
            })
          },
          produce: (onAction, work) =>
            this.brain.plan({
              goal,
              context,
              history: history.slice(),
              ...frame,
              audiovisual: evidence,
              batch,
              onAction: batch ? onAction : undefined,
              signal: work,
            }),
        })
        if (result !== undefined && result !== 'replan') return result
      } catch (error) {
        signal.throwIfAborted()
        if (!error.retryDecision || retryBudget === 0 || turn === 10) throw error
        retryBudget--
        singleRetry = true
        history.push({ error: 'invalid_or_incomplete_decision', operation: error.invalidOperation })
        log({ event: 'retry_decision', mode: 'single', reason: error.message, op: error.invalidOperation })
      } finally {
        admission = signal
        if (mutated && !preview && !signal.aborted) {
          if (response) await response
          else await delay(125, null, { signal })
        }
      }
    }
    if (preview) return 'deferred'
    throw Error('达到 10 轮上限，未确认完成')
  }
}
