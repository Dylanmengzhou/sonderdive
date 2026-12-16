import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { Brain, request } from './brain.js'
import { computerStream, validComputerAction } from './computer-plan.js'

const base = {
  computer: true,
  width: 1440,
  height: 900,
  goal: '调整一下这段文字',
  context: [],
  history: [],
}
const key = { op: 'key', key: 'cmd+shift+]' }
const type = { op: 'type', text: '🌱 原样保留 “\ni” ]}\\ "op": "done"' }
const click = { op: 'click', x: 5, y: 4 }
const drag = {
  op: 'drag',
  points: [
    [0, 0],
    [135, 281],
    [1439, 899],
  ],
}
const wait = { op: 'wait' }
const raw = (...actions) => JSON.stringify({ actions })
const first = (a) => raw(a).slice(0, -2)
const response = (text, reason) => ({
  status: reason ? 'incomplete' : 'completed',
  ...(reason ? { incomplete_details: { reason } } : {}),
  output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
})
const complete = (text) => ({ type: 'response.completed', response: response(text) })
const delta = (delta, sequence_number) => ({ type: 'response.output_text.delta', delta, sequence_number })

function harness(t, { fallback, ...extra } = {}) {
  const ws = new EventEmitter()
  const calls = [],
    http = []
  const sent = Promise.withResolvers()
  ws.readyState = 0
  ws.send = (payload) => sent.resolve(JSON.parse(payload))
  ws.terminate = () => {
    if (ws.readyState !== 3) {
      ws.readyState = 3
      ws.emit('close')
    }
  }
  ws.sendEvent = (event) => ws.emit('message', JSON.stringify(event))
  const brain = new Brain('test-only', {
    connect() {
      queueMicrotask(() => {
        ws.readyState = 1
        ws.emit('open')
      })
      return ws
    },
    async fetch(_, req) {
      http.push(JSON.parse(req.body))
      assert.ok(fallback, 'unexpected network retry')
      return fallback
    },
  })
  t.after(() => brain.close())
  const reply = brain.plan({ ...base, onAction: (a, index) => calls.push([a, index]), ...extra })
  return { reply, ws, calls, http, sent: sent.promise }
}

test('speech fragments and finals share one computer schema, context and screen evidence', () => {
  const recent = [{ role: 'user', text: '新建月报' }]
  const input = {
    ...base,
    app: '文档',
    cursor: { x: 17, y: 4 },
    context: recent,
    history: [{ op: 'click', x: 1, y: 2 }],
    image: 'jpeg',
    audiovisual: { summary: '光标在标题区', frames: 2, samples: 1600, pcm: 'hidden' },
  }
  const body = request({ ...input, partial: true })
  assert.equal(body.store, false)
  assert.equal(body.text.format.name, 'mac_computer')
  assert.deepEqual(body.text.format, request({ ...input, partial: false }).text.format)
  const { items, maxItems } = body.text.format.schema.properties.actions
  assert.equal(maxItems, undefined)
  const ops = items.anyOf.map((v) => v.properties.op.enum[0])
  assert.deepEqual(ops, [
    'click',
    'double',
    'right',
    'move',
    'drag',
    'scroll',
    'type',
    'key',
    'wait',
    'done',
    'ask',
    'blocked',
    'recall',
  ])
  for (const variant of items.anyOf) assert.ok(!Object.hasOwn(variant.properties, 'review'))
  const [{ text }, image] = body.input[0].content
  const parsed = JSON.parse(text)
  assert.deepEqual(parsed.context, recent)
  assert.deepEqual(parsed.history, input.history)
  assert.equal(parsed.partial, true)
  assert.deepEqual(parsed.cursor, input.cursor)
  assert.deepEqual(parsed.audiovisual, { summary: '光标在标题区', frames: 2, samples: 1600 })
  assert.equal(image.image_url, 'data:image/jpeg;base64,jpeg')
})

test('all coordinates and each complete path are validated before dispatch', () => {
  const valid = (a) => validComputerAction(a, base.width, base.height)
  for (const a of [
    drag,
    key,
    type,
    click,
    wait,
    { op: 'right', x: 0, y: 0 },
    { op: 'move', x: 0, y: 899 },
    { op: 'double', x: 1439, y: 3 },
    { op: 'scroll', x: 12, y: 3, dx: -3000, dy: 0 },
    { op: 'type', text: '长'.repeat(2600) },
  ])
    assert.ok(valid(a))
  for (const a of [
    { ...drag, points: [[1, 2]] },
    {
      ...drag,
      points: [
        [1, 2],
        [2, 3, 4],
      ],
    },
    {
      ...drag,
      points: [
        [1, 1],
        [3, 900],
      ],
    },
    {
      ...drag,
      points: [
        [0, 0],
        [4.5, 0],
      ],
    },
    { ...drag, points: [[2, 5], null] },
    {
      ...drag,
      points: [
        [1, 1],
        ['2', 2],
      ],
    },
    { ...click, x: -1 },
    { ...click, x: 1440 },
    { ...click, y: 900 },
    { ...click, review: false },
    { op: 'open', name: 'app' },
    { op: 'scroll', x: 50, y: 50, dx: 0, dy: 0 },
    { op: 'wait', text: 'x' },
    { op: 'type', text: '' },
    { op: 'recall', index: -1 },
  ])
    assert.equal(valid(a), false)
})

test('split drag paths, escaped text, duplicate SSE deltas and consumer mutations do not replay', async (t) => {
  const h = harness(t, { partial: true })
  await h.sent
  const path = { op: 'drag', points: Array.from({ length: 180 }, (_, i) => [i * 3, (i * i) % 900]) }
  const batch = [path, type, key, click]
  const text = raw(...batch)
  const cut = first(path).length - 1
  for (let i = 0; i < cut; i++) h.ws.sendEvent(delta(text[i], i))
  assert.deepEqual(h.calls, [])
  h.ws.sendEvent(delta('}', cut))
  h.ws.sendEvent(delta('}', cut))
  assert.deepEqual(h.calls, [[path, 0]])
  h.calls[0][0].points[0][0] = 21
  for (let i = cut + 1; i < text.length; i++) h.ws.sendEvent(delta(text[i], i))
  assert.deepEqual(h.calls.slice(1), [
    [type, 1],
    [key, 2],
    [click, 3],
  ])
  h.ws.sendEvent(complete(text))
  assert.deepEqual((await h.reply).actions, batch)
  assert.equal(h.calls.length, 4)
})

test('a sequence of 60 repeated paths has no per-canvas counter', () => {
  const batch = Array.from({ length: 60 }, (_, i) => ({
    ...drag,
    points: [
      [7, i],
      [53, i],
    ],
  }))
  const calls = []
  const stream = computerStream({ ...base, onAction: (a) => calls.push(a) }, new AbortController().signal)
  stream.push(raw(...batch))
  assert.deepEqual(calls, batch)
  assert.deepEqual(stream.finish(raw(...batch)), batch)
})

test('a trailing wait requests a fresh observation after dispatched actions', async (t) => {
  const h = harness(t)
  await h.sent
  h.ws.sendEvent(delta(raw(click, key, wait)))
  assert.deepEqual(h.calls, [
    [click, 0],
    [key, 1],
  ])
  h.ws.sendEvent(complete(raw(click, key, wait)))
  const reply = await h.reply
  assert.deepEqual(reply.actions, [click, key, wait])
  assert.deepEqual(h.calls, [
    [click, 0],
    [key, 1],
    [wait, 2],
  ])
  assert.ok(!reply.incomplete)
})

test('standalone states cannot dispatch alongside an input or before final validation', async (t) => {
  const h = harness(t)
  await h.sent
  h.ws.sendEvent(delta(raw(wait)))
  assert.deepEqual(h.calls, [])
  h.ws.sendEvent(complete(raw(wait)))
  await h.reply
  assert.deepEqual(h.calls, [[wait, 0]])
  for (const invalid of [
    raw(wait, key),
    raw({ ...drag, points: [[2, 3], { ...key }] }),
    raw({
      ...drag,
      points: [
        [1, 2],
        [3, 900],
      ],
    }),
    '{"actions":[{"op":"type","text":"x","text":"y"}]}',
    raw({ op: 'click', x: 2, y: 4, review: true }),
  ]) {
    const h = harness(t)
    await h.sent
    h.ws.sendEvent(delta(invalid))
    await assert.rejects(h.reply, (e) => e.retryDecision === true)
    assert.deepEqual(h.calls, [])
  }
})

test('a broken suffix, lost connection, or inconsistent final preserves only the emitted prefix', async (t) => {
  for (const end of [
    (ws) => ws.sendEvent(delta(',{"op":"drag","points":[[0,0],[5,-1]]}')),
    (ws) => ws.sendEvent(complete(raw(key, type))),
    (ws) =>
      ws.sendEvent({
        type: 'response.incomplete',
        response: response(first(click) + ',{', 'max_output_tokens'),
      }),
    (ws) => ws.terminate(),
  ]) {
    const h = harness(t)
    await h.sent
    h.ws.sendEvent(delta(first(click)))
    end(h.ws)
    const result = await h.reply
    assert.equal(result.incomplete, true)
    assert.deepEqual(result.actions, [click])
    assert.deepEqual(h.calls, [[click, 0]])
    assert.deepEqual(h.http, [])
  }
})

test('HTTP recovery gives the same streaming contract across UTF-8 chunk boundaries', async (t) => {
  const received = Promise.withResolvers(),
    release = Promise.withResolvers()
  const encode = (e) => Buffer.from('event: ' + e.type + '\r\ndata: ' + JSON.stringify(e) + '\r\n\r\n')
  const body = async function* () {
    const bytes = encode(delta(first(type), 1))
    for (const byte of bytes) yield Buffer.of(byte)
    received.resolve()
    await release.promise
    yield encode(complete(raw(type, key)))
  }
  const fallback = {
    ok: true,
    headers: new Headers({ 'content-type': 'text/event-stream;charset=utf-8' }),
    body: body(),
  }
  const h = harness(t, { fallback })
  await h.sent
  h.ws.sendEvent(delta('{"actions":[{"op":"click"', 1))
  h.ws.terminate()
  await received.promise
  assert.deepEqual(h.calls, [[type, 0]])
  assert.equal(h.http[0].stream, true)
  release.resolve()
  assert.deepEqual((await h.reply).actions, [type, key])
  assert.deepEqual(h.calls, [
    [type, 0],
    [key, 1],
  ])
})

test('truncated HTTP response preserves a finished action without emitting a partial drag', async (t) => {
  const fallback = {
    ok: true,
    json: async () => response(first(type) + ',{"op":"drag","points":[[5,1]', 'max_output_tokens'),
  }
  const h = harness(t, { fallback })
  await h.sent
  h.ws.terminate()
  const reply = await h.reply
  assert.equal(reply.incomplete, true)
  assert.deepEqual(reply.actions, [type])
  assert.deepEqual(h.calls, [[type, 0]])
})

test('cancellation and consumer errors stop queued effects immediately', async (t) => {
  const ac = new AbortController()
  for (const error of [null, Error('native failure')]) {
    let calls = 0
    const h = harness(t, {
      signal: error ? undefined : ac.signal,
      onAction: () => {
        calls++
        if (error) throw error
        ac.abort()
      },
    })
    await h.sent
    h.ws.sendEvent(delta(raw(click, key)))
    await assert.rejects(h.reply, (e) => e === (error ?? ac.signal.reason))
    assert.equal(calls, 1)
    assert.deepEqual(h.http, [])
  }
})

test('Sol evaluates the changed region before dispatch, preserving image order and canonical stream', () => {
  const seen = []
  const q = {
    ...base,
    goal: '同步刚才的设置',
    visual: { reference: { jpeg: 'best' }, detail: { jpeg: 'detail' }, feedback: { returnedTo: 2 } },
    image: 'new',
    initial: 'initial',
    onAssessment: (e) => seen.push(e),
    onAction: (a) => seen.push(a),
  }
  const body = request(q)
  assert.equal(body.model, 'gpt-6.2-sol')
  assert.equal(body.reasoning.effort, 'low')
  assert.deepEqual(
    body.input[0].content.filter((i) => i.type === 'input_image').map((i) => i.image_url.split(',')[1]),
    ['initial', 'best', 'detail', 'new'],
  )
  const report = { alignment: 'consistent', better: 'current', approach: 'change', evidence: '选项已更新' }
  const value = JSON.stringify({ ...report, actions: [key] })
  const stream = computerStream(q, new AbortController().signal)
  for (const ch of value) stream.push(ch)
  assert.deepEqual(stream.finish(value), [key])
  assert.deepEqual(seen, [report, key])
  const invalid = computerStream(q, new AbortController().signal)
  assert.throws(() => invalid.push(value.replace('current', 'invalid')))
  assert.deepEqual(seen, [report, key])
  const partial = request({ ...q, initial: undefined, partial: true })
  assert.deepEqual(partial.text.format.schema.required, ['actions'])
  assert.equal(partial.input[0].content.length, 2)
})
