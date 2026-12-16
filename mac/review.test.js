import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Control } from './control.js'
import { Dialog } from './dialog.js'
import { ReviewGate } from './review.js'
import { runTurn } from './turn.js'

function setup(options = {}) {
  const dialog = new Dialog()
  const events = [],
    statuses = []
  const trace = (e) => events.push(e)
  const show = (text, id) => statuses.push({ text, id })
  const gate = new ReviewGate({ dialog, trace, show, ...options })
  const ac = new AbortController()
  const ask = () => gate.request('测试窗口 · 下一步', ac.signal)
  const speak = (text) => {
    gate.onset()
    return gate.final(text)
  }
  return { gate, dialog, trace, show, events, statuses, ask, speak, ac }
}

test('only an explicit final result can complete the current review once', async () => {
  for (const phrase of ['我确认', '确认', '确认执行', ' 确认 执行。', '确 定 执 行', 'I confirm']) {
    const { ask, gate, speak, dialog, events, statuses } = setup()
    const pending = ask()
    const { reviewId } = gate.current
    assert.equal(statuses.at(-1).id, reviewId)
    assert.ok(speak('确'))
    assert.equal(gate.current.reviewId, reviewId)
    assert.equal(dialog.hold, undefined)
    assert.ok(speak('我确'))
    assert.equal(gate.current.reviewId, reviewId)
    assert.equal(dialog.hold, undefined)
    assert.ok(speak(phrase))
    assert.deepEqual(await pending, { reviewId, source: 'voice' })
    assert.equal(gate.button(reviewId), false)
    assert.ok(speak(phrase))
    assert.equal(events.filter((e) => e.event === 'approved').length, 1)
    assert.equal(dialog.hold, undefined)
  }
})
test('cancelling, interrupting and embedded approval phrases never approve', async () => {
  for (const text of [
    '不确认',
    '不要发送',
    '取消执行',
    '不要确认执行',
    '确认执行吗',
    '我确认？',
    '输入确认执行',
    '停止',
  ]) {
    const { ask, speak, ac, events } = setup()
    const pending = ask()
    if (!speak(text)) ac.abort()
    await assert.rejects(pending, { message: '该操作已取消' })
    assert.ok(!events.some((e) => e.event === 'approved'))
  }
})
test('late speech and stale buttons cannot grant a different review', async () => {
  const { ask, gate, events, dialog } = setup()
  const first = ask()
  const id = gate.current.reviewId
  gate.onset()
  assert.ok(gate.button(id))
  assert.equal((await first).source, 'button')
  const next = ask()
  assert.ok(gate.final('确认执行'))
  assert.equal(dialog.hold, undefined)
  assert.equal(gate.button(id), false)
  assert.equal(gate.button(undefined), false)
  assert.ok(gate.button(gate.current.reviewId))
  assert.equal((await next).source, 'button')
  assert.equal(events.filter((e) => e.event === 'approved').length, 2)
})
test('voice onset must follow the prompt, empty sound only releases the hold', async () => {
  const { ask, gate, dialog, ac } = setup()
  gate.onset()
  const wait = ask()
  assert.ok(gate.final('确认执行'))
  assert.ok(gate.current)
  gate.onset()
  gate.empty()
  assert.equal(dialog.hold, undefined)
  assert.ok(gate.current)
  ac.abort()
  await assert.rejects(wait)
  assert.equal(gate.current, undefined)
})
test('deadline is enforced even with a delayed timer, timeout cleans up', async () => {
  let now = 0
  const { gate, ask, speak, events } = setup({ timeout: 20, now: () => now })
  const first = ask()
  now += 21
  speak('确认执行')
  await assert.rejects(first, { message: '确认已超时，请重新下达指令' })
  await assert.rejects(ask(), { message: '确认已超时，请重新下达指令' })
  assert.equal(gate.current, undefined)
  assert.equal(events.filter((e) => e.event === 'review_expired').length, 2)
})
function run({ check = {}, goal = '选中指定项', repeat = false } = {}) {
  const rig = setup()
  const { dialog, gate, trace, show } = rig
  const calls = []
  const frame = {
    app: 'Demo',
    bundle: 'offline',
    pid: 12,
    token: 'scene',
    image: 'picture',
    width: 600,
    height: 450,
    snapshotID: 9,
  }
  const prompt = Promise.withResolvers()
  let plans = 0
  const control = new Control({
    apps: [],
    log: trace,
    show,
    bridge: {
      async ask(op, args) {
        calls.push({ op, args })
        return args?.reviewCheck ? { ...frame, stable: true, attempts: 3, ...check } : frame
      },
    },
    brain: {
      async plan() {
        plans++
        const action =
          plans === 1 || repeat
            ? { op: 'click', x: 71 + plans, y: 65, review: true }
            : { op: 'done', text: '已选中', review: false }
        return { action }
      },
    },
    review(text, signal) {
      const pending = gate.request(text, signal)
      prompt.resolve()
      return pending
    },
  })
  const result = runTurn({ control, dialog, goal, signal: AbortSignal.timeout(2200), trace })
  return { ...rig, calls, prompt: prompt.promise, result, plans: () => plans }
}

test('approval resumes the same turn and dispatches the original action exactly once', async () => {
  const { prompt, result, calls, events, dialog, gate, plans } = run()
  await prompt
  gate.onset()
  assert.ok(dialog.hold)
  assert.equal(plans(), 1)
  assert.ok(gate.final('确认执行'))
  await result
  assert.equal(plans(), 2)
  assert.equal(dialog.turns, 1)
  assert.equal(dialog.lines[0].text, '选中指定项')
  assert.equal(dialog.lines.length, 2)
  assert.equal(calls.filter((c) => c.op === 'click').length, 1)
  const approval = events.find((e) => e.event === 'approved')
  const verified = events.find((e) => e.event === 'review_verified')
  assert.equal(verified.reviewId, approval.reviewId)
  assert.equal(verified.attempts, 3)
  const checked = calls.find((c) => c.args?.reviewCheck)
  assert.deepEqual(checked.args, {
    pid: 12,
    token: 'scene',
    originalID: 9,
    reviewCheck: true,
    x: 72,
    y: 65,
  })
  assert.equal(events.filter((e) => e.event === 'utterance' && e.role === 'review').length, 1)
})
test('failed revalidation cannot dispatch or trigger another approval loop', async () => {
  for (const check of [
    { stable: false, reason: 'frame_changed' },
    { stable: false, reason: 'reference_replaced', image: undefined },
    { token: 'other' },
    { pid: 14 },
    { stable: undefined },
  ]) {
    const { prompt, result, calls, speak, plans } = run({ check })
    await prompt
    assert.ok(speak('我确认'))
    await assert.rejects(result, { message: '无法核对原窗口、焦点或内容，这一步未执行。请检查后重试' })
    assert.equal(plans(), 1)
    assert.ok(!calls.some((c) => c.op === 'click'))
  }
})
test('local enter is bound to the reviewed scene and skips the planner', async () => {
  const { prompt, result, gate, calls, plans } = run({ goal: '回车' })
  await prompt
  assert.ok(gate.button(gate.current.reviewId))
  await result
  assert.equal(plans(), 0)
  assert.equal(calls.filter((c) => c.op === 'snapshot').length, 2)
  assert.equal(calls.at(-1).args.token, 'scene')
  assert.equal(calls.at(-1).args.key, 'enter')
})
test('a slightly moved repeated click on an unchanged approved screen stops', async () => {
  const { prompt, result, speak, calls, events } = run({ repeat: true })
  await prompt
  speak('确认执行')
  await assert.rejects(result, { message: '已发出操作，画面没有变化。已停止重复操作，请检查结果' })
  assert.equal(calls.filter((c) => c.op === 'click').length, 1)
  assert.equal(events.filter((e) => e.event === 'confirm_prompt').length, 1)
})
