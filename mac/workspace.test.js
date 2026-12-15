import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as settle } from 'node:timers/promises'
import { WorkspacePicker } from './workspace.js'

// Exercise the real partial/final scheduler. Model decisions and window creation
// are controlled independently, so a slow result can arrive after a correction.
function setup(t, { select, open, current, available } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls = [],
    launches = [],
    events = []
  const picker = new WorkspacePicker({
    planner: {
      async plan(request) {
        calls.push(request)
        const op = await select(request, calls.length)
        return { action: { op } }
      },
    },
    async open(tool, id, signal) {
      launches.push({ tool, id, signal })
      return open ? open(tool, id, signal) : { tool, id }
    },
    trace: (event, id) => events.push({ ...event, id }),
    current,
    available,
  })
  t.after(() => picker.cancel())
  const tick = async () => {
    t.mock.timers.tick(100)
    await settle()
  }
  const partial = (text, flags) => picker.partial({ text, ...flags })
  const finish = (goal, signal = new AbortController().signal) => picker.finish(goal, signal)
  return { picker, tick, calls, launches, events, partial, finish }
}

test('desktop and undecided speech leave workspace selection to the ordinary desktop handler', async (t) => {
  const r = setup(t, { select: ({ workspace }) => (workspace.final ? 'desktop' : 'wait') })
  r.picker.begin(1)
  r.partial('我想看看')
  await r.tick()
  assert.equal(await r.finish('我想看看下周一的火车时刻'), undefined)
  assert.deepEqual(
    r.calls.map((x) => x.workspace.final),
    [false, true],
  )
  assert.equal(r.launches.length, 0)
  assert.ok(r.events.some((e) => e.event === 'workspace_choice' && e.op === 'desktop' && e.final))
})

test('a stable prefix prepares a web workspace while speech continues and the final reuses it', async (t) => {
  const window = { document: 'new' }
  const r = setup(t, { select: () => 'web_canvas', open: () => window })
  r.picker.begin(2)
  r.partial('找个地方画')
  r.partial('找个地方画一张')
  assert.equal(r.launches.length, 0)
  await r.tick()
  assert.equal(r.launches.length, 1)
  assert.equal(r.launches[0].tool, 'web_canvas')
  assert.equal(r.launches[0].id, 2)
  assert.ok(r.events.some((e) => e.event === 'workspace_choice' && e.beforeFinal && !e.final))
  r.partial('找个地方画一张森林地图')
  await r.tick()
  assert.equal(r.calls.length, 1)
  assert.equal(await r.finish('找个地方画一张森林地图，加一条溪流'), window)
  assert.equal(r.calls[1].workspace.prepared, 'web_canvas')
  assert.equal(r.calls[1].workspace.final, true)
  assert.equal(r.launches.length, 1)
  assert.equal(r.launches[0].signal.aborted, false)
})

test('correcting a prepared web request to desktop cancels its pending open and never returns it', async (t) => {
  const pending = Promise.withResolvers()
  const r = setup(t, {
    select: ({ workspace }) => (workspace.final ? 'desktop' : 'web_canvas'),
    open: () => pending.promise,
  })
  r.picker.begin(3)
  r.partial('帮我画个路线图')
  await r.tick()
  assert.equal(r.launches.length, 1)
  assert.equal(await r.finish('先不画了，帮我查路线规划的教程'), undefined)
  assert.equal(r.launches[0].signal.aborted, true)
  pending.resolve({ document: 'late' })
  await settle()
  assert.equal(r.launches.length, 1)
})

test('cancelling a queued probe or an in-flight probe cannot leak work into the next utterance', async (t) => {
  const late = Promise.withResolvers()
  const r = setup(t, { select: ({ workspace }) => (workspace.final ? 'desktop' : late.promise) })
  r.picker.begin(4)
  r.partial('准备一张纸')
  r.picker.cancel()
  await r.tick()
  assert.equal(r.calls.length, 0)
  r.picker.begin(5)
  r.partial('帮我做个速写')
  await r.tick()
  r.picker.begin(6)
  assert.equal(r.calls[0].signal.aborted, true)
  late.resolve('web_canvas')
  await settle()
  assert.equal(await r.finish('显示本月账单'), undefined)
  assert.equal(r.launches.length, 0)
  assert.ok(!r.events.some((e) => e.id === 5 && e.event === 'workspace_choice'))
})

test('a revised prefix invalidates the stale choice even before finalization', async (t) => {
  const stale = Promise.withResolvers()
  const r = setup(t, { select: (_, n) => (n === 1 ? stale.promise : 'desktop') })
  r.picker.begin(7)
  r.partial('我想找个画板')
  await r.tick()
  r.partial('我想找个滑板课程')
  stale.resolve('web_canvas')
  await settle()
  await r.tick()
  assert.deepEqual(
    r.calls.map((x) => x.goal),
    ['我想找个画板', '我想找个滑板课程'],
  )
  assert.equal(r.launches.length, 0)
})

test('resume is allowed only when an existing document was present at the start', async (t) => {
  let current = null
  const existing = { active: true }
  const r = setup(t, {
    current: () => current,
    select: () => 'resume_canvas',
    open: () => existing,
  })
  r.picker.begin(8)
  current = { title: '车站', parts: ['站牌'] }
  assert.equal(await r.finish('继续上一张'), undefined)
  assert.equal(r.launches.length, 0)
  r.picker.begin(9)
  assert.equal(await r.finish('把站牌稍微往左移'), existing)
  assert.equal(r.calls[1].workspace.document, current)
  assert.deepEqual(
    r.launches.map((x) => x.tool),
    ['resume_canvas'],
  )
})

test('external interruption during an open aborts the launch and rejects a late result', async (t) => {
  const pending = Promise.withResolvers()
  const r = setup(t, { select: () => 'web_canvas', open: () => pending.promise })
  r.picker.begin(10)
  const controller = new AbortController()
  const response = r.finish('请绘制一只纸鹤', controller.signal)
  await settle()
  assert.equal(r.launches.length, 1)
  controller.abort()
  assert.equal(r.launches[0].signal.aborted, true)
  pending.resolve({ document: 'interrupted' })
  await assert.rejects(response, { name: 'AbortError' })
  assert.equal(r.launches.length, 1)
})

test('speculative, flushing or unavailable previews do not open windows and final selection remains usable', async (t) => {
  const r = setup(t, { select: () => 'web_canvas', available: () => false })
  r.picker.begin(11)
  r.partial('画一片星云', { speculative: true })
  r.partial('画一片星云', { flushing: true })
  await r.tick()
  assert.equal(r.calls.length, 0)
  r.partial('画一片星云')
  await r.tick()
  assert.equal(r.calls.length, 1)
  assert.equal(r.launches.length, 0)
  assert.deepEqual(await r.finish('画一片星云'), { tool: 'web_canvas', id: 11 })
})

test('unknown routes and planner failures do not create windows or prevent subsequent turns', async (t) => {
  const r = setup(t, {
    select: (_, n) => {
      if (n === 1) throw Error('simulated unavailable planner')
      return n === 2 ? 'unsupported' : 'web_canvas'
    },
  })
  r.picker.begin(12)
  assert.equal(await r.finish('新建一个空白页'), undefined)
  assert.ok(r.events.some((e) => e.event === 'workspace_unavailable' && e.id === 12))
  r.picker.begin(13)
  assert.equal(await r.finish('随便看看'), undefined)
  assert.equal(r.launches.length, 0)
  r.picker.begin(14)
  assert.deepEqual(await r.finish('画点装饰花纹'), { tool: 'web_canvas', id: 14 })
})

test('correcting a provisional new page to an existing one retires the first preparation', async (t) => {
  const r = setup(t, {
    current: () => ({ title: '风车' }),
    select: ({ workspace }) => (workspace.final ? 'resume_canvas' : 'web_canvas'),
  })
  r.picker.begin(15)
  r.partial('我要画一张图')
  await r.tick()
  const selected = await r.finish('我要画一张图，就在刚刚那张上继续')
  assert.equal(selected.tool, 'resume_canvas')
  assert.equal(r.launches[0].signal.aborted, true)
  assert.equal(r.launches[1].signal.aborted, false)
})
