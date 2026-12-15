import test from 'node:test'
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
