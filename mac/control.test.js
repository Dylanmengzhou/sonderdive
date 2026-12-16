import test from 'node:test'
import assert from 'node:assert/strict'
import { Control, localAction, lookup } from './control.js'
import { validate } from './brain.js'

const apps = [
  { id: 'com.apple.TextEdit', name: 'TextEdit', localized: '文本编辑' },
  { id: 'com.apple.Safari', name: 'Safari', localized: 'Safari' },
]
test('exact installed app names, no partial match for multi-step goals', () => {
  assert.equal(lookup(apps, 'safari'), 'com.apple.Safari')
  assert.equal(localAction('打开文本编辑器', apps).appID, 'com.apple.TextEdit')
  assert.equal(localAction('帮我打开浏览器并查找图片', apps), undefined)
  assert.equal(localAction('打开预览', apps), undefined)
  assert.throws(() => lookup([{ id: 'com.apple.Terminal', name: 'Terminal', localized: '终端' }], '终端'))
  assert.equal(localAction('输入Hello World', apps).text, 'Hello World')
})
test('strict action validation', () => {
  for (const a of [
    { op: 'click', x: 50, y: 1 },
    { op: 'key', key: 'cmd+q' },
    { op: 'type', text: 'abc\n' },
    { op: 'open', name: '/bin/bash' },
    { op: 'exec' },
    { op: 'scroll', dy: -10000 },
  ])
    assert.equal(validate({ ...a, review: false }, 50, 50), false)
})
function rig() {
  const calls = []
  const frame = {
    bundle: 'test',
    app: 'test',
    token: 'window',
    image: 'test',
    pid: 1,
    width: 400,
    height: 400,
  }
  const bridge = {
    async ask(op) {
      calls.push(op)
      return { ...frame }
    },
  }
  const brain = {
    async plan() {
      return { action: { review: false, op: 'click', x: 99, y: 99 } }
    },
  }
  const control = new Control({
    bridge,
    brain,
    apps,
    show() {},
    review() {
      throw Error('review')
    },
    log() {},
  })
  return { control, calls, bridge, brain, frame }
}
test('a local operation uses no cloud, no screenshot', async () => {
  const { control, calls } = rig()
  await control.run('向上翻页', new AbortController().signal)
  assert.deepEqual(calls, ['front', 'scroll'])
})
test('changed screenshot never dispatches a stale click and stops after 10 turns', async () => {
  const { control, bridge, calls } = rig()
  const original = bridge.ask
  let i = 0
  bridge.ask = async (op) => ({ ...(await original(op)), image: String(++i) })
  await assert.rejects(control.run('操作', new AbortController().signal), {
    message: '达到 10 轮上限，未确认完成',
  })
  assert.equal(calls.includes('click'), false)
  assert.equal(calls.filter((x) => x === 'scene').length, 10)
})
test('barge in cancels an outstanding decision', async () => {
  const { control, brain, calls } = rig()
  const ac = new AbortController()
  const fn = brain.plan
  brain.plan = async () => {
    ac.abort()
    return fn()
  }
  await assert.rejects(control.run('操作', ac.signal), { name: 'AbortError' })
  assert.ok(!calls.includes('click'))
})
test('review required for enter even if model omits risk', async () => {
  const { control, brain, calls } = rig()
  brain.plan = async () => ({ action: { op: 'key', key: 'enter', review: false } })
  await assert.rejects(control.run('操作', new AbortController().signal), { message: 'review' })
  assert.ok(!calls.includes('key'))
})

import { Dialog } from './dialog.js'
test('empty sound pauses dispatch and resumes the current goal', async () => {
  const { control, bridge, calls } = rig()
  const dialog = new Dialog()
  dialog.begin()
  const run = control.run('向下滚动', new AbortController().signal, { wait: (s) => dialog.wait(s) })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, [])
  dialog.resume()
  await run
  assert.deepEqual(calls, ['front', 'scroll'])
})
test('a clarification retains context and the reply cannot bypass the planner', async () => {
  const { control, brain, calls } = rig()
  const dialog = new Dialog()
  const goal = '创建一个日程'
  const context = dialog.input(goal)
  brain.plan = async () => ({ action: { op: 'ask', text: '哪天？', review: false } })
  await control.run(goal, new AbortController().signal, { context, onQuestion: (q) => dialog.ask(q) })
  assert.equal(dialog.question, true)
  const next = dialog.input('输入明天')
  brain.plan = async ({ context }) => {
    assert.deepEqual(context, [
      { role: 'user', text: goal },
      { role: 'assistant', text: '哪天？' },
    ])
    return { action: { op: 'done', text: '完成', review: false } }
  }
  await control.run('输入明天', new AbortController().signal, { context: next })
  assert.equal(calls.includes('type'), false)
  dialog.clear()
  assert.deepEqual(dialog.input('新目标'), [])
})
test('recover from a transient capture failure only on the original app', async () => {
  const { control, brain, bridge } = rig()
  const old = bridge.ask
  let n = 0
  bridge.ask = async (op, args) => {
    if (op === 'snapshot') {
      assert.equal(args.pid, 1)
      if (n++ === 0) throw Error('窗口已变化')
    }
    return old(op)
  }
  brain.plan = async () => ({ action: { op: 'done', text: '完成', review: false } })
  await control.run('目标', new AbortController().signal)
  assert.equal(n, 2)
})
test('incomplete decision costs at most one retry and no action is dispatched', async () => {
  const { control, brain, calls } = rig()
  let plans = 0
  brain.plan = async () => {
    plans++
    throw Object.assign(Error('incomplete'), { retryDecision: true })
  }
  await assert.rejects(control.run('操作', new AbortController().signal), { message: 'incomplete' })
  assert.equal(plans, 2)
  assert.equal(calls.includes('click'), false)
})
test('an unsupported addition cannot be typed, even if a model would later correct it', async () => {
  const { control, brain, calls } = rig()
  brain.plan = async () => ({ action: { op: 'type', text: 'book tickets for two', review: false } })
  await assert.rejects(control.run('book tickets', new AbortController().signal), {
    message: '输入文字与口述不符，请重新口述要键入的原文',
  })
  assert.ok(!calls.includes('type'))
})

test('a truncated plan retries with a single decision and retains the prior native receipt', async () => {
  const { control, brain, calls } = rig()
  const batchModes = []
  brain.plan = async ({ batch, history }) => {
    batchModes.push(batch)
    if (batchModes.length === 1) return { action: { op: 'key', key: 'left', review: false } }
    assert.equal(history[0].key, 'left')
    if (batchModes.length === 2) throw Object.assign(Error('truncated'), { retryDecision: true })
    return { action: { op: 'done', review: false, text: 'ok' } }
  }
  await control.run('向前移动光标', new AbortController().signal)
  assert.deepEqual(batchModes, [true, true, false])
  assert.equal(calls.filter((c) => c === 'key').length, 1)
})
