import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as settle } from 'node:timers/promises'
import { dispatchStream, RiskPool } from './dispatch.js'
import { maxActions } from './action-stream.js'

const click = { op: 'click', x: 40, y: 35, review: false }
const tab = { op: 'key', key: 'tab', review: false }
const text = { op: 'type', text: '春风', review: false }
const deferred = () => Promise.withResolvers()

function fixture({ check, execute, produce } = {}) {
  const events = [],
    checks = [],
    executed = []
  const source = deferred(),
    ready = deferred(),
    controller = new AbortController()
  let removeCount = 0,
    stale
  const result = dispatchStream({
    signal: controller.signal,
    observe(callback) {
      stale = callback
      return () => {
        removeCount++
      }
    },
    produce(send, signal) {
      ready.resolve({ send, signal })
      return produce ? produce(send, signal) : source.promise
    },
    check(action, index, signal) {
      checks.push({ action, index, signal })
      return check ? check(action, index, signal) : 'allow'
    },
    execute(action, index, risk, signal) {
      executed.push({ action, index, risk, signal })
      return execute?.(action, index, risk, signal)
    },
    trace: (e) => events.push(e),
  })
  return {
    result,
    controller,
    events,
    checks,
    executed,
    ready: ready.promise,
    source,
    stale: () => stale(),
    removed: () => removeCount,
  }
}

test('risk work overlaps generation, while approval and native execution keep original order', async () => {
  const checks = [deferred(), deferred(), deferred()],
    first = deferred()
  const f = fixture({
    check: (_, i) => checks[i].promise,
    execute: (_, i) => (i === 0 ? first.promise : undefined),
  })
  const { send } = await f.ready
  send(click, 0)
  send(tab, 1)
  send(text, 2)
  await settle()
  assert.deepEqual(
    f.checks.map((c) => c.index),
    [0, 1, 2],
  )
  checks[2].resolve('review')
  checks[1].resolve('allow')
  await settle()
  assert.equal(f.executed.length, 0)
  checks[0].resolve('allow')
  await settle()
  assert.deepEqual(
    f.executed.map((e) => e.index),
    [0],
  )
  assert.ok(!f.events.some((e) => e.event === 'stream_end'))
  first.resolve()
  await settle()
  assert.deepEqual(
    f.executed.map((e) => [e.index, e.risk]),
    [
      [0, 'allow'],
      [1, 'allow'],
      [2, 'review'],
    ],
  )
  f.source.resolve({ actions: [click, tab, text] })
  await f.result
  assert.equal(f.executed.length, 3)
  assert.equal(f.removed(), 1)
  assert.equal(f.events.find((e) => e.event === 'stream_end').count, 3)
})

test('stale scene before a decision aborts generation and rejects delayed deltas', async () => {
  const f = fixture()
  const { send, signal } = await f.ready
  f.stale()
  send(click, 0)
  assert.equal(await f.result, 'replan')
  assert.ok(signal.aborted)
  f.source.resolve({ actions: [click] })
  await settle()
  assert.equal(f.checks.length, 0)
  assert.equal(f.executed.length, 0)
  assert.equal(f.removed(), 1)
})

test('a stale frame invalidates all queued approvals even when generation already ended', async () => {
  const approval = deferred()
  const f = fixture({ check: () => approval.promise, produce: () => ({ actions: [click, tab] }) })
  await settle()
  assert.equal(f.checks.length, 2)
  f.stale()
  approval.resolve('allow')
  assert.equal(await f.result, 'replan')
  assert.ok(f.checks.every((x) => x.signal.aborted))
  assert.deepEqual(f.executed, [])
})

test('a failed postcondition cuts off remaining actions without waiting for generation', async () => {
  const f = fixture({ execute: () => 'replan' })
  const { send, signal } = await f.ready
  send(click)
  send(tab)
  assert.equal(await f.result, 'replan')
  assert.ok(signal.aborted)
  send(text)
  assert.deepEqual(
    f.executed.map((e) => e.action),
    [click],
  )
  assert.equal(f.events.at(-1).event, 'stream_cancelled')
})

test('takeover interrupts a held action and denies all further mutations', async () => {
  const held = deferred()
  const f = fixture({ execute: () => held.promise })
  const { send, signal } = await f.ready
  send(click)
  send(tab)
  await settle()
  assert.equal(f.executed.length, 1)
  f.controller.abort()
  assert.ok(signal.aborted && f.executed[0].signal.aborted)
  held.resolve()
  await assert.rejects(f.result, { name: 'AbortError' })
  assert.equal(f.executed.length, 1)
  assert.equal(f.removed(), 1)
})

test('abort can retire an outstanding risk probe even if it ignores the signal', async () => {
  const held = deferred()
  const f = fixture({ check: () => held.promise })
  const { send } = await f.ready
  send(tab)
  await settle()
  const settled = f.result.then(
    () => 'completed',
    (e) => e.name,
  )
  f.controller.abort()
  const immediate = await Promise.race([settled, settle('still waiting')])
  held.resolve('allow')
  await settled
  assert.equal(immediate, 'AbortError')
  assert.deepEqual(f.executed, [])
})

test('transport, risk and execution errors propagate and retire the remaining queue', async () => {
  for (const stage of ['produce', 'check', 'execute']) {
    const error = Error(stage)
    const f = fixture({
      [stage]: async () => {
        throw error
      },
    })
    const { send } = await f.ready
    if (stage !== 'produce') {
      send(click)
      send(tab)
    }
    await assert.rejects(f.result, error)
    assert.equal(f.executed.length, stage === 'execute' ? 1 : 0)
    assert.equal(f.removed(), 1)
  }
})

test('a rejected risk check without a reason cannot authorize an action', async () => {
  const f = fixture({ check: () => Promise.reject(), produce: () => ({ actions: [tab] }) })
  await assert.rejects(f.result)
  assert.deepEqual(f.executed, [])
})

test('control messages wait for completion and cannot certify an earlier mutation', async () => {
  for (const op of ['recall', 'ask', 'wait', 'done', 'blocked']) {
    const msg = { op, review: false }
    const f = fixture({ execute: () => op })
    const { send } = await f.ready
    send(msg)
    await settle()
    assert.equal(f.executed.length, 0)
    f.source.resolve({ actions: [msg] })
    assert.equal(await f.result, op)
    const after = fixture({ produce: () => ({ actions: [tab, msg] }) })
    assert.equal(await after.result, 'replan')
    assert.deepEqual(
      after.executed.map((e) => e.action),
      [tab],
    )
    const mixed = fixture({ produce: () => ({ actions: [msg, tab] }) })
    await assert.rejects(mixed.result)
    assert.deepEqual(mixed.executed, [])
  }
})

test('a disconnected stream cannot turn a partial done into success', async () => {
  const f = fixture()
  const { send } = await f.ready
  send({ op: 'done', review: false, text: 'ok' })
  await settle()
  f.source.reject(Error('disconnected'))
  await assert.rejects(f.result, { message: 'disconnected' })
  assert.deepEqual(f.executed, [])
})

test('malformed callback indices and over-limit arrays never execute the extra step', async () => {
  for (const indices of [[1], [0, 0], Array.from({ length: maxActions + 1 }, (_, i) => i)]) {
    const f = fixture({
      produce: (send) => {
        for (const index of indices) send(tab, index)
      },
    })
    await assert.rejects(f.result)
    assert.ok(f.executed.length < indices.length)
  }
})

test('risk clients are isolated while busy, bounded, reusable and disposed', async () => {
  const clients = []
  const pool = new RiskPool(() => {
    const client = {
      pending: deferred(),
      closed: false,
      plan({ signal }) {
        this.signal = signal
        return this.pending.promise
      },
      close() {
        this.closed = true
      },
    }
    clients.push(client)
    return client
  })
  const controller = new AbortController()
  const assess = () => pool.assess({ signal: controller.signal, riskAction: tab })
  const batch = Array.from({ length: maxActions }, assess)
  assert.equal(await assess(), 'review')
  assert.equal(clients.length, maxActions)
  assert.equal(new Set(clients.map((c) => c.signal)).size, maxActions)
  clients.forEach((c, i) => c.pending.resolve({ action: { op: i === 0 ? 'deny' : 'allow' } }))
  assert.deepEqual(
    await Promise.all(batch),
    clients.map((_, i) => (i === 0 ? 'deny' : 'allow')),
  )
  await assess()
  assert.equal(clients.length, maxActions)
  pool.close()
  assert.ok(clients.every((c) => c.closed))
})

test('late approval after takeover is discarded and a closed pool cannot reclaim an old client', async () => {
  const pending = deferred()
  let created = 0
  const pool = new RiskPool(() => {
    created++
    return { plan: () => pending.promise, close() {} }
  })
  const controller = new AbortController()
  const verdict = pool.assess({ signal: controller.signal, riskAction: click })
  controller.abort()
  pool.close()
  pending.resolve({ action: { op: 'allow' } })
  await assert.rejects(verdict, { name: 'AbortError' })
  await pool.assess({ signal: new AbortController().signal, riskAction: click })
  assert.equal(created, 2)
  pool.close()
})
