import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { Control } from './control.js'
import { Dialog } from './dialog.js'
import { runTurn } from './turn.js'

const pending = { frames: 1, samples: 4544, pending: true }
const full = { frames: 2, samples: 32100, summary: '本轮画面摘要' }
const complete = { op: 'done', review: false, text: '已核对' }

function rig() {
  const abort = new AbortController()
  const inputs = [],
    events = [],
    calls = []
  const ready = Promise.withResolvers()
  const result = Promise.withResolvers()
  const frame = {
    bundle: 'test',
    app: 'test',
    pid: 9,
    token: 'window',
    image: 'photo',
    width: 300,
    height: 201,
    stable: true,
  }
  const control = new Control({
    bridge: {
      async ask(op) {
        calls.push(op)
        return frame
      },
    },
    brain: {
      async plan() {
        return { action: complete }
      },
    },
    apps: [],
    show() {},
    review: async () => assert.fail('Unexpected approval'),
  })
  const run = (overrides = {}) =>
    runTurn({
      goal: '核对窗口',
      dialog: new Dialog(),
      signal: abort.signal,
      trace: (e) => events.push(e),
      liveAV: { ready: ready.promise, result: result.promise },
      control,
      ...overrides,
    })
  const plan = (decide) => {
    control.brain.plan = async ({ audiovisual, image }) => {
      assert.equal(image, frame.image)
      inputs.push(audiovisual)
      return { action: await decide(inputs.length) }
    }
  }
  return { ready, result, run, plan, inputs, events, calls, control, abort }
}

test('a live turn waits for submission and early navigation, not text generation', async () => {
  const { ready, result, run, plan, inputs, calls } = rig()
  const early = Promise.withResolvers()
  plan(() => complete)
  const task = run({ early: early.promise })
  await tick()
  assert.deepEqual(calls, [])
  ready.resolve({ ...pending, extra: 'private', review: true })
  await tick()
  assert.deepEqual(calls, [])
  early.resolve([])
  await task
  assert.deepEqual(inputs, [pending])
  result.reject(Error('late error'))
  await tick()
})

test('a late summary enriches a subsequent plan without retroactively changing the first', async () => {
  const { ready, result, run, plan, inputs } = rig()
  ready.resolve(pending)
  plan((n) => {
    if (n > 1) return complete
    result.resolve({ ...full, image: 'never forward', review: true })
    return { op: 'recall', index: 0, review: false }
  })
  await run()
  assert.deepEqual(inputs, [pending, full])
})

test('a 500ms readiness timeout falls back to the current window and still requires review', async () => {
  const { ready, result, run, plan, inputs, events, control, calls } = rig()
  plan(() => ({ op: 'click', x: 22, y: 19, review: true }))
  control.review = async () => {
    throw Error('declined')
  }
  const before = performance.now()
  await assert.rejects(run({ goal: '点击发送' }), { message: 'declined' })
  const elapsed = performance.now() - before
  assert.ok(elapsed >= 450 && elapsed < 1800)
  assert.deepEqual(inputs, [undefined])
  assert.ok(events.some((e) => e.event === 'av_deferred' && e.reason === 'ready_timeout'))
  assert.ok(events.some((e) => e.event === 'review_required'))
  assert.ok(!calls.includes('label') && !calls.includes('click'))
  const eventCount = events.length
  ready.resolve(pending)
  result.resolve(full)
  await tick()
  assert.equal(events.length, eventCount)
})

test('failed summary removes pending evidence and never bypasses Enter confirmation', async () => {
  const { ready, result, run, plan, inputs, events, control, calls } = rig()
  ready.resolve(pending)
  plan((n) => {
    if (n > 1) return { op: 'key', key: 'enter', review: false }
    result.reject(Error('encoder failed'))
    return { op: 'recall', index: 0, review: false }
  })
  control.review = async () => {
    throw Error('declined')
  }
  await assert.rejects(run(), { message: 'declined' })
  assert.deepEqual(inputs, [pending, undefined])
  assert.ok(events.some((e) => e.event === 'av_deferred' && e.reason === 'summary_failed'))
  assert.ok(!calls.includes('key'))
})

test('no evidence fabricated from missing audio or rejected capture', async () => {
  for (const invalid of [undefined, { frames: 2, samples: 0, pending: true }]) {
    const { ready, result, run, plan, inputs, events } = rig()
    plan(() => complete)
    if (invalid) ready.resolve(invalid)
    else ready.reject(Error('unavailable'))
    await run()
    assert.deepEqual(inputs, [undefined])
    assert.ok(events.some((e) => e.event === 'av_deferred'))
    result.reject(Error('no media'))
  }
})

test('late results after barge-in cannot leak into the next turn or trigger actions', async () => {
  const prior = rig()
  const first = prior.run()
  prior.abort.abort()
  await assert.rejects(first, { name: 'AbortError' })
  assert.deepEqual(prior.calls, [])
  const next = rig()
  next.plan(() => complete)
  const second = next.run()
  prior.ready.resolve(full)
  prior.result.resolve(full)
  await tick()
  assert.deepEqual(next.inputs, [])
  next.ready.resolve(pending)
  await second
  assert.deepEqual(next.inputs, [pending])
})

test('legacy audiovisual callers still wait for and require an actual summary', async () => {
  const { run, plan, inputs, calls } = rig()
  plan(() => complete)
  const strict = Promise.withResolvers()
  const task = run({ liveAV: undefined, audiovisual: strict.promise })
  await tick()
  assert.deepEqual(calls, [])
  strict.resolve(pending)
  await assert.rejects(task, { message: '音视频输入不完整，本轮暂停' })
  await run({ liveAV: undefined, audiovisual: Promise.resolve(full) })
  assert.deepEqual(inputs, [full])
})
