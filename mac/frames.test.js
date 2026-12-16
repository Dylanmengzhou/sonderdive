import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { FrameRing, unreadable } from './frames.js'

// All input, including timestamps and thumbnail bytes, is synthetic.
function sample(seq, overrides = {}) {
  return {
    seq,
    pid: 42,
    token: 'view-a',
    bundle: 'example.offline',
    width: 72,
    height: 32,
    jpeg: 'synthetic-' + seq,
    ...overrides,
  }
}
const signal = () => new AbortController().signal

function rig(t, options = {}) {
  let now = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(performance, 'now', () => now)
  const tick = (n) => {
    now += n
    t.mock.timers.tick(n)
  }
  const reads = [],
    traces = []
  const bridge = {
    ask(op) {
      assert.equal(op, 'videoFrame')
      const pending = Promise.withResolvers()
      reads.push(pending)
      return pending.promise
    },
  }
  const ring = new FrameRing({ bridge, trace: (e) => traces.push(e), interval: 10000, ...options })
  const publish = async (frame) => {
    const read = ring.refresh()
    const request = reads.at(-1)
    if (frame instanceof Error) request.reject(frame)
    else request.resolve(frame)
    return read
  }
  t.after(() => ring.stop())
  ring.start()
  return { ring, reads, traces, publish, tick }
}

test('concurrent readers share one request and do not stack background polls', async (t) => {
  const { ring, reads, publish, tick } = rig(t, { interval: 60 })
  ring.start()
  const a = ring.refresh(),
    b = ring.refresh()
  assert.equal(a, b)
  tick(250)
  assert.equal(reads.length, 1)
  const first = await publish(sample(1))
  assert.equal(await a, first)
  assert.equal(await b, first)
  tick(59)
  assert.equal(reads.length, 1)
  tick(1)
  assert.equal(reads.length, 2)
  await publish(sample(2))
  ring.stop()
  tick(200)
  assert.equal(await ring.refresh(), undefined)
  assert.equal(reads.length, 2)
})

test('stopping and restarting drops a delayed frame without clearing the newer read', async (t) => {
  const { ring, reads, publish } = rig(t)
  const old = ring.refresh()
  ring.stop()
  ring.start()
  const current = ring.refresh()
  assert.equal(reads.length, 2)
  reads[0].resolve(sample(90))
  assert.equal(await old, undefined)
  assert.equal(ring.latest(), undefined)
  assert.equal(ring.refresh(), current)
  const fresh = await publish(sample(1))
  assert.equal(await current, fresh)
  assert.equal(ring.latest(), fresh)
  assert.equal(ring.frames.length, 1)
})

test('old-generation failures cannot erase a recovered window or notify retired listeners', async (t) => {
  const { ring, reads, publish, traces } = rig(t)
  const prior = ring.refresh(),
    seen = []
  ring.watch((frame) => seen.push(frame))
  ring.stop()
  ring.start()
  const current = await publish(sample(3))
  reads[0].reject(Error('old bridge unavailable'))
  await prior
  assert.deepEqual(seen, [undefined])
  assert.equal(ring.latest(), current)
  assert.deepEqual(traces, [])
})

test('refreshes still observations and ignores blinks without spending the revision or capacity budget', async (t) => {
  const { ring, publish, tick } = rig(t, { capacity: 2 })
  const seen = []
  const unwatch = ring.watch((frame) => seen.push(frame.seq))
  const thumb = Buffer.alloc(6912, 12)
  const first = await publish(sample(2, { thumb: thumb.toString('base64') }))
  tick(450)
  const duplicate = await publish(sample(2, { thumb: thumb.toString('base64') }))
  assert.ok(duplicate.seen > first.seen)
  tick(400)
  assert.equal(ring.latest(), duplicate)
  thumb[0] = 180
  const blink = await publish(sample(3, { thumb: thumb.toString('base64') }))
  assert.equal(blink.revision, first.revision)
  assert.deepEqual(ring.frames, [blink])
  thumb.fill(180)
  const changed = await publish(sample(4, { thumb: thumb.toString('base64') }))
  assert.equal(changed.revision, first.revision + 1)
  assert.deepEqual(seen, [2, 4])
  unwatch()
  const next = await publish(sample(5))
  assert.deepEqual(ring.frames, [changed, next])
  assert.deepEqual(seen, [2, 4])
})

test('expired frames, mismatched identities and reordered inputs are not recent observations', async (t) => {
  const { ring, publish, tick } = rig(t)
  const first = await publish(sample(12))
  assert.equal(ring.latest(42, 'view-a'), first)
  assert.equal(ring.latest(41, 'view-a'), undefined)
  assert.equal(ring.latest(42, 'view-b'), undefined)
  tick(549)
  assert.equal(await publish(sample(11)), undefined)
  assert.equal(ring.latest(), first)
  tick(1)
  assert.equal(ring.latest(), undefined)
  const newWindow = await publish(sample(1, { token: 'view-b', jpeg: first.jpeg }))
  assert.equal(newWindow.revision, first.revision + 1)
  assert.equal(ring.latest(42, 'view-b'), newWindow)
})

test('quality transitions are revisions even for identical encoded images', async (t) => {
  const { ring, publish } = rig(t)
  const update = (frameQuality) => publish(sample(1, { frameQuality }))
  const old = await update(undefined)
  assert.equal(unreadable(old), false)
  const white = await update({ uniform: true, opaque: true })
  const transparent = await update({ uniform: false, opaque: false })
  assert.ok(unreadable(white) && unreadable(transparent))
  assert.equal(white.revision, old.revision + 1)
  assert.equal(transparent.revision, white.revision)
  const visible = await update({ uniform: false, opaque: true })
  assert.equal(visible.revision, white.revision + 1)
  assert.equal(unreadable(visible), false)
})

test('settle waits for a changed view, then restarts its quiet period only on changes', async (t) => {
  const { ring, publish, tick } = rig(t)
  const original = await publish(sample(1))
  let resolved = false
  const waiting = ring.settle(original, signal(), 300, 50).then((frame) => {
    resolved = true
    return frame
  })
  tick(70)
  await publish(sample(1))
  await flush()
  assert.equal(resolved, false)
  await publish(sample(2))
  tick(40)
  await publish(sample(3))
  tick(35)
  const latest = await publish(sample(4, { jpeg: 'synthetic-3' }))
  tick(14)
  await flush()
  assert.equal(resolved, false)
  tick(1)
  assert.equal(await waiting, latest)
  assert.equal(ring.listeners.size, 0)
})

test('the deadline bounds both static and continuously changing frames', async (t) => {
  const { ring, publish, tick } = rig(t)
  const still = await publish(sample(1))
  const same = ring.settle(still, signal(), 180, 60)
  tick(180)
  assert.equal(await same, still)
  const motion = ring.settle(still, signal(), 200, 60)
  let last
  for (let i = 2; i <= 5; i++) {
    tick(45)
    last = await publish(sample(i))
  }
  tick(20)
  assert.equal(await motion, last)
  assert.equal(ring.listeners.size, 0)
})

test('already-observed revisions settle without another frame, cancellation is isolated per listener', async (t) => {
  const { ring, publish, tick } = rig(t)
  const old = await publish(sample(1))
  const fresh = await publish(sample(2))
  const ac = new AbortController()
  const cancelled = ring.settle(old, ac.signal, 300, 25)
  const other = ring.settle(old, signal(), 300, 25)
  ac.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  assert.equal(ring.listeners.size, 1)
  tick(25)
  assert.equal(await other, fresh)
  assert.equal(ring.listeners.size, 0)
  assert.throws(() => ring.settle(old, ac.signal), { name: 'AbortError' })
})

test('loss of the stream releases waiters and recovery must publish a new revision', async (t) => {
  const { ring, traces, publish } = rig(t)
  const first = await publish(sample(1))
  const waiter = ring.settle(first, signal())
  await publish(Error('simulated loss'))
  assert.equal(await waiter, undefined)
  assert.equal(ring.latest(), undefined)
  assert.equal(ring.listeners.size, 0)
  await publish(Error('still offline'))
  assert.deepEqual(traces, [{ event: 'frame_gap', reason: 'simulated loss' }])
  const recovered = await publish(sample(1))
  assert.equal(recovered.revision, first.revision + 1)
  const pending = ring.settle(recovered, signal())
  ring.stop()
  assert.equal(await pending, undefined)
  assert.equal(await ring.settle(recovered, signal()), undefined)
})

test('out-of-scope, blocked and incomplete native responses invalidate cached pixels', async (t) => {
  const { ring, publish } = rig(t, { scope: (frame) => frame.pid === 42 })
  let seq = 0
  for (const invalid of [
    { pid: 51 },
    { bundle: 'com.apple.Terminal' },
    { seq: 0 },
    { jpeg: '' },
    { token: '' },
  ]) {
    await publish(sample(++seq))
    assert.ok(ring.latest())
    await publish(sample(++seq, invalid))
    assert.equal(ring.latest(), undefined)
    assert.equal(ring.frames.length, 0)
  }
})
