import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { SpeechStream } from './stream.js'
import { Control, localAction } from './control.js'
import { Dialog } from './dialog.js'
import { runTurn } from './turn.js'
import { request } from './brain.js'

const apps = [
  { id: 'test.one', name: 'One', localized: '画布' },
  { id: 'test.two', name: 'Two', localized: '闹钟' },
  { id: 'test.three', name: 'Three', localized: '画布助手' },
  { id: 'com.apple.terminal', name: 'Terminal', localized: '终端' },
]
function setup({ planner, settleMs = 1 } = {}) {
  const calls = [],
    events = [],
    plans = []
  let front = { pid: 1, app: 'Sample', bundle: 'test.demo', token: 'before' }
  const bridge = {
    async ask(op, args = {}) {
      calls.push({ op, ...args })
      if (op === 'open') {
        const app = apps.find((a) => a.id === args.appID)
        assert.ok(app)
        front = { pid: 2, app: app.localized, bundle: app.id, token: 'after' }
      }
      if (op === 'snapshot') return { ...front, image: 'pixels', width: 600, height: 360, stable: true }
      if (op === 'focusSearch') return { focused: true }
      return { ...front }
    },
  }
  const trace = (e) => events.push(e)
  const stream = new SpeechStream({ bridge, apps, trace, show() {}, settleMs, planner })
  const dialog = new Dialog()
  const control = new Control({
    apps,
    bridge,
    log: trace,
    show() {},
    review: () => assert.fail('unexpected review'),
    brain: {
      async plan(options) {
        plans.push(structuredClone(options.history))
        return { action: { op: 'done', text: '观察完成', review: false } }
      },
    },
  })
  const partial = (text, extra = {}) => stream.partial({ event: 'partial', text, ...extra })
  const finish = (goal) =>
    runTurn({
      control,
      dialog,
      early: stream.finish(goal),
      trace,
      signal: AbortSignal.timeout(2000),
      goal,
    })
  const actions = () =>
    calls.map((c) => c.op).filter((op) => !['front', 'scene', 'snapshot'].includes(op))
  stream.begin()
  return {
    bridge,
    dialog,
    stream,
    partial,
    finish,
    events,
    plans,
    control,
    actions,
    change: () => {
      front.token = 'changed'
    },
  }
}

test('normal speech can launch then focus a search before final, with one turn and real receipts', async () => {
  const r = setup()
  r.partial('先打开画布然后')
  await sleep(20)
  assert.deepEqual(r.actions(), ['open'])
  r.partial('先打开画布然后搜索周')
  await sleep(20)
  assert.deepEqual(r.actions(), ['open', 'focusSearch'])
  assert.equal(r.dialog.turns, 0)
  await r.finish('先打开画布然后搜索周报')
  assert.deepEqual(r.actions(), ['open', 'focusSearch'])
  assert.deepEqual(
    r.plans[0].map((a) => a.op),
    ['open', 'focusSearch'],
  )
  assert.equal(r.dialog.turns, 1)
  assert.equal(r.dialog.lines[0].activity[0].app, '画布')
  assert.equal(r.events.filter((e) => e.event === 'early_executed' && e.beforeFinal).length, 2)
})
test('final still handles polite short commands locally without repeating a launch or scroll', async () => {
  assert.deepEqual(localAction('算了打开闹钟吧', apps), { op: 'open', appID: 'test.two' })
  for (const [phrase, op] of [
    ['打开闹钟', 'open'],
    ['向上翻页', 'scroll'],
  ]) {
    const r = setup()
    r.partial(phrase)
    await sleep(20)
    r.partial(phrase)
    await r.finish(phrase + '吧')
    assert.deepEqual(r.actions(), [op])
    assert.ok(r.events.some((e) => e.event === 'early_reused'))
    assert.equal(r.plans.length, 0)
  }
})
test('preview guesses, tail flush and ambiguous app names cannot initiate actions', async () => {
  for (const [text, extra] of [
    ['打开闹钟', { speculative: true }],
    ['向下滚动', { flushing: true }],
    ['打开画布'],
    ['请打开终端'],
    ['打开不存在的程序'],
    ['先不要打开闹钟'],
    ['确认执行'],
    ['输入打开闹钟'],
    ['点击发布'],
    ['回车'],
  ]) {
    const r = setup()
    r.partial(text, extra)
    await sleep(12)
    assert.deepEqual(r.actions(), [], text)
    r.stream.cancel('test')
  }
})
test('new ASR hypothesis invalidates the old timer, manual takeover and endpoint also disarm it', async () => {
  const r = setup({ settleMs: 10 })
  r.partial('打开闹钟')
  r.partial('打开画布助手')
  await sleep(40)
  const steps = await r.stream.finish('打开画布助手')
  assert.deepEqual(
    steps.map((a) => a.appID),
    ['test.three'],
  )
  r.stream.begin()
  r.partial('向下滚动')
  r.stream.cancel('manual')
  r.stream.begin()
  r.partial('打开闹钟')
  await r.stream.finish('停止')
  await sleep(30)
  assert.deepEqual(r.actions(), ['open'])
})
test('voice navigation pins the original scene and never posts to another window', async () => {
  const r = setup()
  r.partial('找到上一行')
  r.change()
  await sleep(20)
  assert.ok(r.events.some((e) => e.reason === 'scene_changed'))
  assert.deepEqual(r.actions(), [])
})
test('in-flight launch finishing after the speech endpoint is still consumed once', async () => {
  const r = setup()
  const ask = r.bridge.ask,
    wait = Promise.withResolvers()
  r.bridge.ask = async (op, args) => {
    if (op === 'open') await wait.promise
    return ask(op, args)
  }
  r.partial('打开闹钟')
  await sleep(20)
  const done = r.finish('打开闹钟')
  wait.resolve()
  await done
  assert.deepEqual(r.actions(), ['open'])
  assert.ok(r.events.some((e) => e.event === 'early_executed' && !e.beforeFinal))
})
test('model cannot repeat an early action, and a corrected target stays usable', async () => {
  const r = setup()
  r.partial('打开闹钟')
  await sleep(15)
  let count = 0
  r.control.brain.plan = async () => ({
    action:
      ++count === 1
        ? { op: 'open', name: '闹钟', review: false }
        : { op: 'done', text: '就绪', review: false },
  })
  await r.finish('打开闹钟然后查看时间')
  assert.deepEqual(r.actions(), ['open'])
  assert.equal(count, 2)
  const next = setup()
  next.partial('打开闹钟')
  await sleep(20)
  await next.finish('打开画布助手')
  assert.equal(next.dialog.lines[0].activity.at(-1).app, '画布助手')
})
test('indirect launch sends only the candidate and speech fragment, and budget is one decision', async () => {
  const inputs = []
  const r = setup({
    planner: {
      async plan(input) {
        inputs.push(input)
        return { action: { op: 'open' } }
      },
    },
  })
  r.partial('能不能用闹钟设置新的')
  r.partial('能不能用闹钟设置新的提醒')
  await sleep(20)
  assert.deepEqual(r.actions(), ['open'])
  assert.equal(inputs.length, 1)
  const body = request({ ...inputs[0], image: 'unused', context: [{ text: 'never' }] })
  assert.deepEqual(JSON.parse(body.input[0].content[0].text), {
    candidate: '闹钟',
    partial: '能不能用闹钟设置新的',
  })
  assert.equal(body.input[0].content.length, 1)
})
test('late or revised predictions are dropped, a cloud failure cannot block the final command', async () => {
  for (const kind of ['late', 'revised', 'failed', 'decline']) {
    const wait = Promise.withResolvers()
    const r = setup({ planner: { plan: () => wait.promise } })
    r.partial('我想去闹钟里面看看')
    if (kind === 'late') await r.stream.finish('我想去闹钟里面看看')
    if (kind === 'revised') r.partial('我说的是别的')
    if (kind === 'failed') wait.reject(Error('offline'))
    else wait.resolve({ action: { op: kind === 'decline' ? 'wait' : 'open' } })
    await sleep(18)
    assert.deepEqual(r.actions(), [])
    if (kind === 'failed') {
      await r.finish('打开闹钟')
      assert.deepEqual(r.actions(), ['open'])
    }
  }
})
