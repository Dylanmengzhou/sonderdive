import test from 'node:test'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { PassThrough, Writable } from 'node:stream'
import { Omni } from './omni.js'
import { readPCM } from '../minicpm/media.js'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { AVInput, newView } from './av.js'
import { request } from './brain.js'
import { serializeEvent } from './audit.js'
import { runTurn } from './turn.js'
import { Dialog } from './dialog.js'

const frame = {
  jpeg: 'x',
  pid: 8,
  seq: 1,
  token: 'one',
  width: 96,
  height: 72,
  app: 'Example',
  bundle: 'example.app',
}
const span = (endSample, startSample = 0) => ({ startSample, endSample })
const signal = () => new AbortController().signal
function harness(opts = {}) {
  const traces = [],
    calls = [],
    sessions = []
  const av = new AVInput({
    bridge: {
      ask: async (op) => {
        assert.equal(op, 'videoFrame')
        return frame
      },
    },
    trace: (e) => traces.push(e),
    model: {
      begin(receive) {
        sessions.push(receive)
        let index = 0
        return {
          push(pcm, image) {
            calls.push({ pcm, image })
            receive({ event: 'encoded', added: 100, visual: !!image, index: ++index })
          },
          end() {
            receive({ event: 'text', text: '一个目标' })
            receive({ event: 'done' })
          },
          cancel() {},
        }
      },
      close() {},
    },
    ...opts,
  })
  return { av, traces, calls, sessions }
}
test('AV uses exactly the VAD span even with pre-roll, buffer wrap and queued speech', async () => {
  const { av, calls, traces } = harness()
  const skip = av.buffer.length - 824
  av.audio(Buffer.alloc(skip, 8))
  const spoken = Buffer.alloc(73000)
  for (let i = 0; i < spoken.length; i++) spoken[i] = i % 239
  av.audio(spoken)
  av.audio(Buffer.alloc(2000, 9))
  const start = skip / 2
  av.begin(1, span(start + 6144, start))
  av.advance(span(start + 26000, start))
  await tick()
  assert.ok(traces.some((e) => e.event === 'av_encoded' && e.beforeFinal))
  const result = await av.finish(span(start + spoken.length / 2, start), signal())
  assert.equal(result.frames, 1)
  assert.equal(result.samples, spoken.length / 2)
  assert.deepEqual(Buffer.concat(calls.map((c) => c.pcm)), spoken)
  av.close()
  assert.ok(av.buffer.every((x) => x === 0))
})
test('overlapping reads share the first frame and the final frame reflects a change', async () => {
  const pending = Promise.withResolvers()
  let tries = 0
  const { av, calls } = harness({
    bridge: { ask: () => (++tries === 1 ? pending.promise : { ...frame, seq: 8, jpeg: 'y' }) },
  })
  av.audio(Buffer.alloc(75000))
  av.begin(1, span(6100))
  av.advance(span(32000))
  await tick()
  assert.equal(tries, 1)
  pending.resolve(frame)
  await tick()
  const result = await av.finish(span(37000), signal())
  assert.equal(result.frames, 2)
  assert.deepEqual(
    calls.filter((c) => c.image).map((c) => c.image),
    ['x', 'y'],
  )
})
test('partial frame, stale speech and missing image cannot authorize a turn', async () => {
  for (const config of [{ scope: () => false }, { bridge: { ask: async () => ({ pid: 3 }) } }]) {
    const { av, calls } = harness(config)
    av.audio(Buffer.alloc(8000))
    av.begin(1, span(512))
    await assert.rejects(av.finish(span(3000), signal()))
    assert.equal(calls.length, 0)
  }
  const { av } = harness()
  av.audio(Buffer.alloc(1000))
  av.begin(1, span(100))
  await assert.rejects(av.finish(span(400, 99), signal()))
  const control = { run: () => assert.fail('Unverified action') }
  await assert.rejects(
    runTurn({
      control,
      dialog: new Dialog(),
      goal: 'test',
      signal: signal(),
      trace: () => {},
      audiovisual: Promise.resolve({ samples: 3200, frames: 0, summary: 'x' }),
    }),
  )
})
test('aborted and late model events never contaminate the next command', async () => {
  const { av, sessions } = harness()
  av.audio(Buffer.alloc(32000))
  av.begin(1, span(2048))
  const c = new AbortController()
  const ending = av.finish(span(8000), c.signal)
  c.abort()
  await assert.rejects(ending)
  av.begin(2, span(10500, 8500))
  sessions[0]({ event: 'text', text: '过期内容' })
  sessions[0]({ event: 'done' })
  const value = await av.finish(span(15500, 8500), signal())
  assert.equal(value.summary, '一个目标')
  assert.equal(value.samples, 7000)
})
test('deduplication is limited to nearly identical views in the same window', () => {
  const pixels = Buffer.alloc(6912, 0)
  const a = { ...frame, thumb: pixels.toString('base64') }
  pixels.fill(127, 0, 3)
  assert.ok(!newView(a, { ...a, jpeg: 'y', thumb: pixels.toString('base64') }))
  assert.ok(newView(a, { ...a, token: 'different' }))
  pixels.fill(255, 0, 40)
  assert.ok(newView(a, { ...a, jpeg: 'z', thumb: pixels.toString('base64') }))
})
test('Terra receives only a bounded set of evidence fields, never a raw AV packet or an approval', () => {
  const audiovisual = {
    summary: 'sample observation',
    frames: 2,
    samples: 12345,
    review: true,
    audio: 'raw_audio',
    jpeg: 'raw_frame',
    thumb: 'raw_thumb',
    token: 'raw_token',
  }
  const body = request({ goal: 'inspect', history: [], audiovisual })
  const payload = JSON.parse(body.input[0].content[0].text)
  assert.deepEqual(payload.audiovisual, { summary: 'sample observation', frames: 2, samples: 12345 })
  assert.equal(payload.goal, 'inspect')
  const probe = request({ goal: 'inspect', candidate: 'Application', audiovisual })
  assert.equal(JSON.parse(probe.input[0].content[0].text).audiovisual, undefined)
  for (const value of [serializeEvent(audiovisual), JSON.stringify(body)])
    assert.equal(value.includes('raw_'), false)
})

// A synthetic solid-blue JPEG. No screen, microphone or weights are opened.
const jpeg =
  '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABNAAEBAAAAAAAAAAAAAAAAAAAABwEBAQEAAAAAAAAAAAAAAAAAAAUHEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgASABgAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AjgDf0oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB/9k='

async function controlledWorker(t, { timeout = 2000, onWrite = (_, done) => done() } = {}) {
  const writes = []
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stdin = new Writable({
    write(chunk, _, done) {
      const command = JSON.parse(chunk.toString())
      writes.push(command)
      onWrite(command, done)
    },
  })
  child.kill = () => {
    child.killed = true
    child.stdout.end()
    child.emit('close')
  }
  const reply = (turnId, event, data = {}) => {
    child.stdout.write(JSON.stringify({ turnId, event, ...data }) + '\n')
  }
  const model = new Omni({ spawnWorker: () => child })
  const { av } = harness({ model, timeout, bridge: { ask: async () => ({ ...frame, jpeg }) } })
  t.after(() => av.close())
  const warm = av.warm()
  reply(0, 'ready')
  await warm
  return { av, child, writes, reply }
}

test('live readiness waits for a successful AV write, not encoding or text generation', async (t) => {
  let release
  const { av, writes, reply } = await controlledWorker(t, {
    onWrite(command, done) {
      if (command.op === 'push') release = done
      else done()
    },
  })
  const pcm = Buffer.alloc(16000, 17)
  av.audio(pcm)
  av.begin(1, span(500))
  const { ready, result } = av.finishLive(span(8000), signal())
  let submitted = false
  ready.then(() => {
    submitted = true
  })
  await tick()
  assert.deepEqual(
    writes.map((c) => c.op),
    ['start'],
  )
  reply(1, 'started')
  await tick()
  assert.equal(submitted, false)
  assert.equal(av.connected, false)
  const [{ audio, frame: image }] = writes.at(-1).units
  assert.deepEqual(readPCM(audio), pcm)
  assert.ok(existsSync(image))
  release()
  assert.deepEqual(await ready, { frames: 1, samples: 8000, pending: true })
  assert.equal(av.connected, true)
  assert.deepEqual(
    writes.map((c) => c.op),
    ['start', 'push'],
  )
  reply(1, 'encoded', { index: 1, visual: true, added: 96 })
  await tick()
  assert.equal(writes.at(-1).op, 'end')
  assert.ok(!existsSync(audio) && !existsSync(image))
  reply(1, 'text', { text: '完整内容' })
  reply(1, 'done')
  assert.deepEqual(await result, { frames: 1, samples: 8000, summary: '完整内容' })
})

test('cancelled chunks and starts do not pile up behind a slow native encode', async (t) => {
  const { av, child, writes, reply } = await controlledWorker(t)
  av.audio(Buffer.alloc(200000))
  av.begin(1, span(6144))
  reply(1, 'started')
  av.advance(span(50000))
  const first = av.finishLive(span(58000), signal())
  assert.deepEqual(await first.ready, { frames: 1, samples: 4544, pending: true })
  const firstFile = writes.at(-1).units[0].audio
  for (let id = 2; id <= 5; id++) {
    av.begin(id, span(64000, 60000))
    // Ignore both promises on superseded utterances, as during takeover.
    av.finishLive(span(68000, 60000), signal())
    await tick()
  }
  await assert.rejects(first.result)
  assert.deepEqual(
    writes.map((c) => c.op),
    ['start', 'push'],
  )
  assert.ok(existsSync(firstFile))
  av.begin(6, span(74000, 70000))
  const current = av.finishLive(span(79000, 70000), signal())
  reply(1, 'encoded', { index: 1, visual: true, added: 99 })
  assert.ok(!existsSync(firstFile))
  assert.equal(writes.at(-1).turnId, 6)
  reply(6, 'started')
  assert.deepEqual(await current.ready, { frames: 1, samples: 9000, pending: true })
  reply(6, 'encoded', { index: 1, visual: true, added: 100 })
  await tick()
  assert.deepEqual(
    writes.map((c) => c.op),
    ['start', 'push', 'start', 'push', 'end'],
  )
  reply(6, 'text', { text: '新一轮' })
  reply(6, 'done')
  assert.equal((await current.result).summary, '新一轮')
  assert.ok(!child.killed)
})

test('aborting during generation isolates late text and keeps only the latest turn', async (t) => {
  const { av, writes, reply } = await controlledWorker(t)
  av.audio(Buffer.alloc(64000))
  av.begin(1, span(512))
  const abort = new AbortController()
  const previous = av.finishLive(span(8000), abort.signal)
  reply(1, 'started')
  await previous.ready
  reply(1, 'encoded', { index: 1, visual: true, added: 96 })
  await tick()
  assert.equal(writes.at(-1).op, 'end')
  abort.abort()
  await assert.rejects(previous.result, { name: 'AbortError' })
  av.begin(2, span(9500, 8500))
  const queued = av.finishLive(span(15000, 8500), signal())
  av.begin(3, span(17000, 16000))
  await assert.rejects(queued.ready)
  await assert.rejects(queued.result)
  reply(1, 'text', { text: '过期' })
  assert.equal(writes.length, 3)
  reply(1, 'done')
  assert.deepEqual(
    writes.map((c) => c.turnId),
    [1, 1, 1, 3],
  )
})

test('a turn deadline rejects both signals without killing the loaded worker', async (t) => {
  const { av, child, reply, writes } = await controlledWorker(t, { timeout: 25 })
  av.audio(Buffer.alloc(36000))
  av.begin(1, span(512))
  const expired = av.finishLive(span(6000), signal())
  await assert.rejects(expired.ready, { message: 'MiniCPM 处理超时，已停止本轮操作' })
  await assert.rejects(expired.result)
  assert.ok(!child.killed)
  av.begin(2, span(7600, 7000))
  reply(1, 'started')
  assert.deepEqual(
    writes.map((c) => c.turnId),
    [1, 2],
  )
})

test('both paths reject invalid boundaries and missing frames without poisoning a retry', async () => {
  const { av } = harness({ scope: () => false })
  av.finishLive(span(1000), signal())
  av.audio(Buffer.alloc(8000))
  av.begin(1, span(500))
  const failed = av.finishLive(span(2000), signal())
  await assert.rejects(failed.ready)
  await assert.rejects(failed.result)
  av.scope = () => true
  av.begin(2, span(2600, 2400))
  const retry = av.finishLive(span(4000, 2400), signal())
  assert.equal((await retry.ready).samples, 1600)
  assert.equal((await retry.result).summary, '一个目标')
})
