import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { ComputerLoop } from './computer.js'

const done = { op: 'done', text: '已核对结果' }
const drag = {
  op: 'drag',
  points: [
    [5, 10],
    [17, 20],
    [36, 40],
  ],
}
const reply = (...actions) => ({ actions })
async function until(check) {
  const deadline = performance.now() + 3000
  while (!check()) {
    if (performance.now() > deadline) throw Error('Timed out waiting for ' + check)
    await sleep(4)
  }
}
function rig(t, plan, send = async () => ({ ok: true }), options = {}) {
  const calls = [],
    actions = [],
    events = [],
    signals = []
  let seq = 0
  const c = new ComputerLoop({
    brain: {
      plan: (q) => {
        calls.push(q)
        return plan(q, calls.length)
      },
    },
    bridge: {
      send: (r) => signals.push(r.op),
      async ask(op, args) {
        if (op === 'computerFrame')
          return {
            pid: 14,
            displayID: 1,
            seq: ++seq,
            app: 'Demo',
            width: 800,
            height: 640,
            jpeg: 'image-' + seq,
          }
        assert.equal(op, 'computer')
        assert.equal(args.pid, 14)
        actions.push(args.action)
        return send(args.action, actions.length)
      },
    },
    pace: 0,
    settle: 0,
    retry: 0,
    trace: (e) => events.push(e),
    ...options,
  })
  t.after(() => c.cancel('test_end'))
  c.begin(1)
  return { c, calls, actions, events, signals }
}

test('first streamed drag lands while speech and the original plan are still in progress; receipt survives final', async (t) => {
  const first = Promise.withResolvers()
  const { c, calls, actions, events } = rig(t, (q, n) => {
    if (n === 1) {
      q.onAction(drag, 0)
      return first.promise
    }
    return reply(q.partial ? { op: 'wait' } : done)
  })
  c.partial({ text: '请在左边画一个形状' })
  await until(() => actions.length === 1)
  assert.equal(calls.length, 1)
  assert.equal(events.at(-1).beforeFinal, true)
  c.final('请在左边画一个形状')
  first.resolve(reply(drag))
  await until(() => !c.current)
  assert.equal(actions.length, 1)
  assert.ok(calls.at(-1).history.some((a) => a.op === 'drag' && a.duringSpeech))
  assert.equal(calls.at(-1).partial, false)
  assert.notEqual(calls[0].image, calls.at(-1).image)
  assert.equal(c.dialog.lines[0].activity[0].op, 'drag')
  const final = events.find((e) => e.event === 'speech_final')
  assert.equal(final.early, 1)
  assert.ok(final.leadMs >= 0 && final.firstDispatchMs >= 0)
})

test('speculative audio can start planning but cannot dispatch without the primary transcript', async (t) => {
  const { c, calls, actions } = rig(t, (q, n) => reply(n === 1 ? drag : done))
  c.partial({ text: '挪一下图标', speculative: true })
  await until(() => calls.length)
  await sleep(10)
  assert.equal(actions.length, 0)
  c.partial({ text: '挪一下图标' })
  await until(() => actions.length === 1)
  c.final('挪一下图标')
  await until(() => !c.current)
  assert.equal(actions.length, 1)
})

test('ASR corrections abandon an obsolete pending proposal even if it later emits after abort', async (t) => {
  const late = Promise.withResolvers()
  const { c, calls, actions } = rig(t, async (q, n) => {
    if (n === 1) {
      await late.promise
      q.onAction(drag, 0)
      return reply(drag)
    }
    return reply(n === 2 ? { op: 'scroll', x: 5, y: 3, dx: 0, dy: 99 } : done)
  })
  c.partial({ text: '画到下一格' })
  await until(() => calls.length)
  c.partial({ text: '滑到下一页' })
  await until(() => actions.length)
  assert.ok(calls[0].signal.aborted)
  late.resolve()
  c.final('滑到下一页')
  await until(() => !c.current)
  assert.deepEqual(
    actions.map((a) => a.op),
    ['scroll'],
  )
})

test('correction during an outstanding drag releases it and drops queued keys before planning the new target', async (t) => {
  const native = Promise.withResolvers()
  const { c, calls, actions, signals } = rig(
    t,
    (q, n) => (n === 1 ? reply(drag, { op: 'key', key: 'enter' }) : reply(done)),
    () => native.promise,
  )
  c.partial({ text: '把标记拖到下方' })
  await until(() => actions.length)
  c.final('改到左侧')
  assert.deepEqual(signals, ['cancelComputer'])
  native.resolve({ ok: false, posted: true, reason: 'cancelled' })
  await until(() => !c.current)
  assert.deepEqual(
    actions.map((a) => a.op),
    ['drag'],
  )
  assert.ok(calls[1].history.some((e) => e.error === 'cancelled' && e.posted))
})

test('free input and keyboard submission use only computer, with no verb matching or review', async (t) => {
  const batch = [
    { op: 'key', key: 'cmd+l' },
    { op: 'type', text: 'https://example.org/' },
    { op: 'key', key: 'enter' },
  ]
  const { c, calls, actions, events } = rig(t, (q, n) => (n === 1 ? reply(...batch) : reply(done)))
  c.final('带我去示例域名主页')
  await until(() => !c.current)
  assert.deepEqual(actions, batch)
  assert.equal(calls.length, 2)
  assert.ok(calls.every((q) => q.computer))
  assert.ok(!events.some((e) => e.event === 'confirm_prompt'))
})

test('progressing plans can exceed both old turn and stroke counts, and receive fresh visual feedback', async (t) => {
  const { c, calls, actions } = rig(t, (q, n) => (n <= 15 ? reply(...Array(5).fill(drag)) : reply(done)))
  c.final('继续补充线条')
  await until(() => !c.current)
  assert.equal(actions.length, 75)
  assert.equal(new Set(calls.map((q) => q.image)).size, 16)
  assert.equal(c.dialog.lines[0].activity.length, 75)
})

test('a failed response after its first physical action must not replay it', async (t) => {
  const { c, calls, actions } = rig(t, (q, n) => {
    if (n === 1) {
      q.onAction(drag, 0)
      throw Error('interrupted stream')
    }
    if (n === 2) throw Error('malformed')
    return reply(done)
  })
  c.final('请给图形加条边')
  await until(() => !c.current)
  assert.equal(actions.length, 1)
  assert.equal(calls.length, 3)
  assert.ok(calls[2].history.some((a) => a.op === 'drag'))
  assert.ok(calls[2].history.some((a) => a.error === 'malformed'))
})

test('manual takeover interrupts an in-flight action, ignores its late batch, preserves the next goal', async (t) => {
  const native = Promise.withResolvers()
  const { c, actions, calls, signals } = rig(
    t,
    (q, n) => (n === 1 ? reply(drag, drag) : reply(done)),
    () => native.promise,
  )
  c.final('把这两个都移动到右边')
  await until(() => actions.length)
  c.cancel('manual')
  assert.equal(signals.at(-1), 'cancelComputer')
  native.resolve({ ok: false, posted: true, reason: 'partial' })
  c.begin(2)
  c.final('用这个新位置')
  await until(() => !c.current)
  assert.equal(actions.length, 1)
  assert.equal(calls[1].context[0].text, '把这两个都移动到右边')
  assert.equal(calls[1].context[1].kind, 'interrupted')
})

test('false speech alarm resumes prior work; repeated failures stay bounded and a new task is accepted', async (t) => {
  const stale = Promise.withResolvers()
  const { c, calls, events, actions } = rig(t, (q, n) => {
    if (n === 1) return stale.promise
    if (n <= 4) throw Error('bad response')
    return reply(done)
  })
  c.final('翻到下一张')
  await until(() => calls.length)
  c.begin(2)
  c.empty()
  stale.resolve(reply(drag))
  await until(() => !c.current)
  assert.equal(actions.length, 0)
  assert.equal(calls.length, 4)
  assert.equal(events.at(-1).event, 'command_failed')
  c.begin(3)
  c.final('恢复工作')
  await until(() => !c.current)
  assert.equal(events.at(-1).state, 'done')
})

test('an unacknowledged OS input is never sent again on timeout', async (t) => {
  const { c, actions, signals } = rig(
    t,
    () => reply(drag),
    async () => {
      throw Object.assign(Error('timeout'), { unknownResult: true })
    },
  )
  c.final('挪动内容')
  await until(() => !c.current)
  assert.deepEqual(signals, ['cancelComputer'])
  assert.equal(actions.length, 1)
})

test('a new partial need not wait behind a slow plan and a late proposal cannot duplicate native events', async (t) => {
  const slow = Promise.withResolvers()
  const calls = []
  const primary = {
    plan: (q) => {
      calls.push(q)
      return q.partial ? slow.promise : reply(done)
    },
    fork: () => ({
      plan: (q) => {
        calls.push(q)
        return reply({ op: 'key', key: 'cmd+f' })
      },
    }),
  }
  const { c, actions, events } = rig(t, null, undefined, { brain: primary })
  c.partial({ text: '请找' })
  await until(() => calls.length === 1)
  c.partial({ text: '请找今年的' })
  await until(() => actions.length === 1)
  assert.equal(calls[1].partial, true)
  assert.equal(calls[0].image, calls[1].image)
  assert.ok(calls[0].signal.aborted)
  c.final('请找今年的订单', { voiceEndLagMs: 400 })
  slow.resolve(reply({ op: 'key', key: 'enter' }))
  await until(() => !c.current)
  assert.deepEqual(actions, [{ op: 'key', key: 'cmd+f' }])
  const final = events.find((e) => e.event === 'speech_final')
  assert.ok(final.speechLeadMs < 0)
  assert.ok(Math.abs(final.leadMs - final.speechLeadMs - 400) <= 2)
})

test('a replaced ASR prefix is paired with the original screen for post-action reconciliation', async (t) => {
  const { c, actions, calls, events } = rig(t, (q, n) =>
    n === 1 ? reply({ op: 'click', x: 12, y: 20 }) : reply(q.partial ? { op: 'wait' } : done),
  )
  c.partial({ text: '选中南边' })
  await until(() => actions.length)
  c.final('选中蓝边的那条记录')
  await until(() => !c.current)
  const last = calls.at(-1)
  assert.equal(last.initial, calls[0].image)
  assert.notEqual(last.initial, last.image)
  assert.deepEqual(last.supersededSpeech, ['选中南边'])
  assert.ok(events.some((e) => e.event === 'reconcile' && e.hasBaseline))
})

test('a more complete primary transcript can take over before a stale word fragment drives input', async (t) => {
  const a = Promise.withResolvers(),
    b = Promise.withResolvers()
  const calls = []
  const brain = {
    plan: (q) => {
      calls.push(q)
      if (!q.partial) return reply(done)
      return calls.length === 1 ? a.promise : reply({ op: 'wait' })
    },
    fork: () => ({
      plan: (q) => {
        calls.push(q)
        return calls.length === 2 ? b.promise : reply({ op: 'wait' })
      },
    }),
  }
  const { c, actions, events } = rig(t, null, undefined, { brain })
  c.partial({ text: '选中项', speculative: true })
  await until(() => calls.length)
  c.partial({ text: '选中' })
  assert.equal(calls[0].signal.aborted, false)
  c.partial({ text: '选中项目二' })
  await until(() => calls.length === 2)
  a.resolve(reply({ op: 'click', x: 20, y: 12 }))
  await until(() => events.some((e) => e.reason === 'fresher_prefix'))
  assert.equal(actions.length, 0)
  b.resolve(reply({ op: 'click', x: 20, y: 50 }))
  await until(() => actions.length === 1)
  c.final('选中项目二')
  await until(() => !c.current)
  assert.deepEqual(actions, [{ op: 'click', x: 20, y: 50 }])
})
