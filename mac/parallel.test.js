import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { Control } from './control.js'
import { LivePlanner } from './parallel.js'
import { FrameRing } from './frames.js'

const focus = { op: 'focusSearch', review: false }
const key = { op: 'key', key: 'cmd+f', review: false }
const click = { op: 'click', x: 25, y: 26, review: false }
const ready = { op: 'ready', review: false }
const done = { op: 'done', text: '已核对', review: false }
const goal = '把当前窗口切到查找状态'
const earlier = '我想在这个窗口内进行查找'

async function rig(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const actions = [],
    events = [],
    calls = []
  const frame = {
    pid: 12,
    app: 'offline',
    bundle: 'example',
    token: 'window',
    seq: 1,
    jpeg: 'v1',
    image: 'v1',
    snapshotID: 1,
    width: 650,
    height: 420,
    stable: true,
  }
  const bridge = {
    async ask(op, args) {
      calls.push({ op, args })
      if (['videoFrame', 'pinFrame', 'front', 'scene', 'snapshot'].includes(op)) return { ...frame }
      actions.push({ op, ...args })
      return { focused: true }
    },
  }
  const trace = (e) => events.push(e)
  const frames = new FrameRing({ bridge, trace })
  frames.start()
  await frames.refresh()
  const risk = { assess: async () => 'allow' }
  const brain = { plan: async () => ({ action: key }) }
  const desktop = new Control({
    bridge,
    brain,
    frames,
    apps: [],
    show() {},
    review() {
      throw Error('unexpected')
    },
    risk,
    log: trace,
  })
  const planner = { plan: async () => ({ action: focus }) }
  const live = new LivePlanner({ bridge, frames, trace, planner, desktop, apps: [], show() {} })
  const signal = new AbortController().signal
  const flush = async (ms = 120) => {
    t.mock.timers.tick(ms)
    await tick()
  }
  const partial = async (text = earlier, extra = {}) => {
    live.partial({ text, ...extra })
    await flush()
  }
  live.begin(1)
  t.after(() => {
    live.cancel('test')
    frames.stop()
  })
  return {
    frame,
    frames,
    live,
    planner,
    desktop,
    brain,
    actions,
    events,
    calls,
    risk,
    bridge,
    signal,
    partial,
    flush,
  }
}
test('partial planning uses the live frame before final and hands off only confirmed effects', async (t) => {
  const r = await rig(t)
  r.planner.plan = async ({ image, goal, batch, partial, onAction }) => {
    assert.equal(image, r.frame.jpeg)
    assert.equal(goal, earlier)
    assert.ok(batch && partial)
    onAction(focus, 0)
    onAction(focus, 1)
    return { action: focus }
  }
  await r.partial()
  assert.deepEqual(
    r.actions.map((a) => a.op),
    ['focusSearch'],
  )
  const early = await r.live.finish(goal)
  assert.equal(early.length, 1)
  r.brain.plan = async ({ history }) => {
    assert.equal(history[0].status, 'executed_during_speech')
    return { action: done }
  }
  await r.desktop.run(goal, r.signal, { early })
  assert.equal(r.actions.length, 1)
  assert.equal(
    r.events.some((e) => e.event === 'live_executed' && e.beforeFinal),
    true,
  )
})
test('a complete intent starts the full planner before the classifier stream ends', async (t) => {
  const r = await rig(t)
  const end = Promise.withResolvers()
  r.planner.plan = async ({ onAction }) => {
    onAction(ready, 0)
    await end.promise
    return { action: ready }
  }
  await r.partial()
  assert.equal(r.actions[0]?.key, 'cmd+f')
  assert.equal(r.actions[0].duringSpeech, true)
  assert.ok(r.events.some((e) => e.event === 'stream_frame' && e.phase === 'during_speech'))
  end.resolve()
  const early = await r.live.finish(goal)
  assert.equal(early[0]?.key, 'cmd+f')
  await r.desktop.run('查找', r.signal, { early })
  assert.equal(r.actions.length, 1)
})
test('an early click must pass risk, a fresh target check and the native speech guard', async (t) => {
  const r = await rig(t)
  r.planner.plan = async () => ({ action: ready })
  r.brain.plan = async () => ({ action: click })
  await r.partial()
  assert.equal(r.actions[0]?.duringSpeech, true)
  assert.equal(r.calls.find((c) => c.op === 'snapshot').args.originalID, 1)
  assert.ok(r.events.find((e) => e.event === 'risk_verdict' && e.verdict === 'allow'))
})
test('full partial planner cannot type, commit, review or act on uncertainty', async (t) => {
  const r = await rig(t)
  r.planner.plan = async () => ({ action: ready })
  r.risk.assess = async () => 'review'
  for (const action of [
    click,
    { ...key, key: 'enter' },
    { ...key, review: true },
    { op: 'type', text: '窗口', review: false },
  ]) {
    r.live.begin(2)
    r.brain.plan = async () => ({ action })
    await r.partial()
    assert.deepEqual(await r.live.finish(goal), [])
  }
  assert.equal(r.actions.length, 0)
  assert.ok(!r.events.some((e) => e.event === 'review_required'))
})
test('ASR revision, endpoint, preview, flush and manual takeover cannot release old work', async (t) => {
  const r = await rig(t)
  for (const mode of ['revision', 'finish', 'manual', 'flushing', 'speculative', 'window']) {
    const plan = Promise.withResolvers()
    r.planner.plan = async () => plan.promise
    r.live.begin(9)
    await r.partial(earlier, { speculative: mode === 'speculative' })
    if (mode === 'revision') r.live.partial({ text: '只说说不用操作' })
    if (mode === 'finish') await r.live.finish(earlier)
    if (mode === 'manual') r.live.cancel('manual')
    if (mode === 'flushing') r.live.partial({ text: earlier, flushing: true })
    if (mode === 'window') {
      r.frame.token = 'other'
      await r.frames.refresh()
    }
    plan.resolve({ action: focus })
    await tick()
    assert.equal(r.actions.length, 0, mode)
  }
})
test('a new screen invalidates queued checks and switches to the latest frame', async (t) => {
  const r = await rig(t)
  const check = Promise.withResolvers()
  r.risk.assess = async () => check.promise
  const inputs = []
  r.brain.plan = async ({ onAction, image }) => {
    inputs.push(image)
    if (inputs.length > 1) return { action: done }
    onAction(click, 0)
    onAction(key, 1)
    return { actions: [click, key] }
  }
  const run = r.desktop.run(goal, r.signal)
  await tick()
  assert.ok(r.events.some((e) => e.event === 'risk_start'))
  Object.assign(r.frame, { jpeg: 'v2', image: 'v2', seq: 2 })
  await r.frames.refresh()
  await run
  check.resolve('allow')
  await tick()
  assert.deepEqual(inputs, ['v1', 'v2'])
  assert.equal(r.actions.length, 0)
})
test('two streamed navigation actions run in order before the producer finishes, then observe once', async (t) => {
  const r = await rig(t)
  const end = Promise.withResolvers()
  let plans = 0
  r.brain.plan = async ({ onAction }) => {
    if (plans++) return { action: done }
    onAction({ ...key, key: 'left' }, 0)
    onAction({ ...key, key: 'right' }, 1)
    await end.promise
    return { actions: [key, key] }
  }
  const run = r.desktop.run(goal, r.signal)
  await tick()
  assert.deepEqual(
    r.actions.map((a) => a.key),
    ['left', 'right'],
  )
  assert.equal(r.events.filter((e) => e.event === 'stream_end').length, 0)
  end.resolve()
  await r.flush(550)
  await run
  assert.equal(plans, 2)
  assert.equal(r.events.filter((e) => e.event === 'response_observed').length, 2)
})
test('persistent empty or transparent pixels never reach the model', async (t) => {
  const r = await rig(t)
  let plans = 0
  r.brain.plan = async () => {
    plans++
    return { action: done }
  }
  r.frame.frameQuality = { opaque: true, uniform: true }
  await r.frames.refresh()
  const run = assert.rejects(r.desktop.run(goal, r.signal), /空白/)
  await tick()
  await r.flush(160)
  await r.flush(160)
  await run
  assert.equal(plans, 0)
  assert.equal(r.actions.length, 0)
  assert.equal(r.events.filter((e) => e.event === 'unreadable_frame').length, 3)
})
test('unchanged wait loops end after two waits', async (t) => {
  const r = await rig(t)
  let plans = 0
  r.brain.plan = async () => {
    plans++
    return { action: { op: 'wait', review: false } }
  }
  const run = assert.rejects(r.desktop.run(goal, r.signal), /画面未改变/)
  await tick()
  await r.flush(430)
  await r.flush(430)
  await run
  assert.equal(plans, 3)
})
