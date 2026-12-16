import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { actionStream } from './action-stream.js'
import { Brain, request, validate } from './brain.js'

const click = { op: 'click', x: 54, y: 12, review: false }
const tab = { op: 'key', key: 'tab', review: false }
const text = { op: 'type', text: '甲" },{ "op": "done" } \\ 🌿', review: false }
const options = { goal: '将当前选项选中', width: 200, height: 150, batch: true }
const json = (...actions) => JSON.stringify({ actions })
const prefix = json(click).slice(0, -2)
const completed = (text) => ({
  status: 'completed',
  service_tier: 'fast',
  usage: { total_tokens: 30 },
  output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
})

function harness(t, fallback) {
  const sockets = [],
    http = [],
    callbacks = []
  const opened = Promise.withResolvers()
  function connect() {
    const ws = new EventEmitter()
    ws.readyState = 0
    ws.send = (data) => {
      ws.request = JSON.parse(data)
      opened.resolve(ws)
    }
    ws.terminate = () => {
      if (ws.readyState === 3) return
      ws.readyState = 3
      ws.emit('close')
    }
    ws.dispatch = (e) => ws.emit('message', JSON.stringify(e))
    ws.delta = (delta, sequence_number) =>
      ws.dispatch({ type: 'response.output_text.delta', delta, sequence_number })
    ws.complete = (text) => ws.dispatch({ type: 'response.completed', response: completed(text) })
    sockets.push(ws)
    queueMicrotask(() => {
      if (ws.readyState === 0) {
        ws.readyState = 1
        ws.emit('open')
      }
    })
    return ws
  }
  const brain = new Brain('offline', {
    connect,
    fetch: async (_url, args) => {
      http.push(JSON.parse(args.body))
      assert.ok(fallback, 'unexpected HTTP retry')
      return { ok: true, json: async () => completed(fallback) }
    },
  })
  t.after(() => brain.close())
  const plan = (extra) =>
    brain.plan({ ...options, onAction: (action, index) => callbacks.push({ action, index }), ...extra })
  return { plan, opened: opened.promise, callbacks, sockets, http }
}

test('strict array request reuses desktop variants and stops at five', () => {
  const body = request(options)
  assert.equal(body.store, false)
  const { strict, schema } = body.text.format
  assert.equal(strict, true)
  const list = schema.properties.actions
  assert.deepEqual([list.minItems, list.maxItems], [1, 5])
  assert.deepEqual(list.items, request({ ...options, batch: false }).text.format.schema.properties.action)
  for (const item of list.items.anyOf) assert.ok(item.required.includes('review'))
})

test('fragmented tokens, escaped delimiters and split surrogate pairs preserve exact prefixes', () => {
  const raw = json(click, text, tab).replace('54', '5.4e1').replace('甲', '\\u7532')
  for (let i = 0; i <= raw.length; i++) {
    const calls = []
    const s = actionStream({
      signal: new AbortController().signal,
      validate: (a) => validate(a, 200, 150),
      onAction: (a, n) => calls.push({ a, n }),
    })
    s.push(raw.slice(0, i))
    s.push(raw.slice(i))
    assert.deepEqual(s.finish(raw), [click, text, tab])
    assert.deepEqual(
      calls,
      [click, text, tab].map((a, n) => ({ a, n })),
    )
  }
})

test('callback runs synchronously on each brace; repeated delta IDs and final response never replay', async (t) => {
  const h = harness(t),
    response = h.plan()
  const ws = await h.opened
  assert.equal(ws.request.type, 'response.create')
  ws.delta(prefix.slice(0, -1), 1)
  assert.equal(h.callbacks.length, 0)
  ws.delta('}', 2)
  assert.deepEqual(h.callbacks, [{ action: click, index: 0 }])
  ws.delta('}', 2)
  h.callbacks[0].action.x = 80
  ws.delta(',' + JSON.stringify(tab), 3)
  assert.equal(h.callbacks.length, 2)
  ws.complete(json(click, tab, text))
  assert.deepEqual(await response, {
    action: click,
    actions: [click, tab, text],
    tier: 'fast',
    usage: { total_tokens: 30 },
  })
  assert.deepEqual(
    h.callbacks.map((c) => c.index),
    [0, 1, 2],
  )
  assert.equal(h.http.length, 0)
})

test('identical actions with separate indices remain separate actions', async (t) => {
  const h = harness(t),
    response = h.plan()
  const ws = await h.opened
  for (const ch of json(tab, tab).split('')) ws.delta(ch)
  ws.complete(json(tab, tab))
  await response
  assert.deepEqual(h.callbacks, [
    { action: tab, index: 0 },
    { action: tab, index: 1 },
  ])
})

test('malformed objects, nested actions and unknown keys cannot dispatch', () => {
  for (const raw of [
    '{"actions":[{"op":"key","key":"tab","review":true,"review":false}]}',
    '{"actions":[{"op":"key","key":"tab","review":false,"extra":0}]}',
    '{"actions":[{"op":"click","x":1,"y":5}]}',
    '{"actions":[{"op":"type","text":{"op":"click"},"review":false}]}',
    '{"actions":[{"op":"type","text":["nothing"],"review":false}]}',
    '{"actions":[{"op":"wait","__proto__":null,"review":false}]}',
    '{"nested":' + json(tab) + '}',
    json(),
    json({ ...click, x: 200 }),
    json({ ...tab, key: 'cmd+q' }),
    ' '.repeat(32769) + json(tab),
  ]) {
    let count = 0
    const stream = actionStream({
      validate: (a) => validate(a, 200, 150),
      signal: new AbortController().signal,
      onAction: () => count++,
    })
    assert.throws(() => stream.push(raw))
    assert.equal(count, 0)
    assert.throws(() => stream.finish(json(tab)))
  }
})

test('a sixth action is never dispatched, including in a single delta', async (t) => {
  const h = harness(t),
    response = h.plan()
  const ws = await h.opened
  ws.delta(json(tab, tab, tab, tab, tab, tab))
  await assert.rejects(response)
  assert.equal(h.callbacks.length, 5)
  assert.equal(h.http.length, 0)
})

test('changed, shortened or invalid final output never releases a mismatched suffix', async (t) => {
  for (const final of [
    json(tab, text),
    json(),
    json(click, { ...tab, review: 'no' }),
    json(click, tab).slice(0, -1),
  ]) {
    const h = harness(t),
      response = h.plan()
    const ws = await h.opened
    ws.delta(prefix)
    ws.complete(final)
    await assert.rejects(response, (error) => !error.retryDecision)
    assert.deepEqual(h.callbacks, [{ action: click, index: 0 }])
    assert.equal(h.http.length, 0)
  }
})

test('disconnect or incomplete response after first callback cannot retry the effect', async (t) => {
  for (const fail of [
    (ws) => ws.terminate(),
    (ws) => ws.dispatch({ type: 'error', error: { code: 'server_error' } }),
    (ws) => ws.dispatch({ type: 'response.incomplete', response: { status: 'incomplete' } }),
    (ws) => ws.emit('message', '{missing'),
    (ws) => ws.delta(',{"op":"unknown","review":false}'),
    (ws) => ws.delta('different', 1),
  ]) {
    const h = harness(t),
      response = h.plan()
    const ws = await h.opened
    ws.delta(prefix, 1)
    fail(ws)
    await assert.rejects(response, (error) => !error.retryDecision)
    assert.equal(h.callbacks.length, 1)
    assert.equal(h.http.length, 0)
  }
})

test('HTTP fallback is permitted before the first action; full array validated before callbacks', async (t) => {
  for (const valid of [true, false]) {
    const h = harness(t, json(click, valid ? tab : { ...tab, review: null })),
      response = h.plan()
    const ws = await h.opened
    ws.delta(prefix.slice(0, -1))
    ws.terminate()
    if (valid) assert.deepEqual((await response).actions, [click, tab])
    else await assert.rejects(response)
    assert.equal(h.http.length, 1)
    assert.equal(h.callbacks.length, valid ? 2 : 0)
  }
})

test('abort from callback stops the rest of the same delta and all late responses', async (t) => {
  const h = harness(t),
    controller = new AbortController(),
    calls = []
  const response = h.plan({
    signal: controller.signal,
    onAction: (a) => {
      calls.push(a)
      controller.abort()
    },
  })
  const ws = await h.opened
  ws.delta(json(tab, text))
  ws.complete(json(tab, text))
  await assert.rejects(response, { name: 'AbortError' })
  assert.deepEqual(calls, [tab])
  assert.equal(h.http.length, 0)
})

test('consumer rejection stops the socket without silently continuing or retrying', async (t) => {
  const h = harness(t)
  const failure = Error('queue closed')
  const response = h.plan({
    onAction: () => {
      throw failure
    },
  })
  const ws = await h.opened
  ws.delta(json(tab, text))
  await assert.rejects(response, failure)
  assert.equal(ws.readyState, 3)
  assert.equal(h.http.length, 0)
})

test('partial mode allows reversible preparation only and excludes focusSearch from final decisions', async (t) => {
  const focus = { op: 'focusSearch', review: false }
  const schema = request({ ...options, partial: true }).text.format.schema
  assert.deepEqual(
    schema.properties.actions.items.anyOf.map((x) => x.properties.op.enum[0]),
    ['open', 'scroll', 'focusSearch', 'ready', 'wait'],
  )
  const h = harness(t),
    response = h.plan({ partial: true })
  const ws = await h.opened
  ws.delta(json(focus))
  ws.complete(json(focus))
  assert.deepEqual((await response).action, focus)
  for (const action of [
    tab,
    click,
    text,
    { ...focus, review: true },
    { op: 'done', text: 'ok', review: false },
  ]) {
    const r = harness(t),
      p = r.plan({ partial: true })
    ;(await r.opened).delta(json(action))
    await assert.rejects(p)
    assert.equal(r.callbacks.length, 0)
  }
  const r = harness(t),
    p = r.plan()
  ;(await r.opened).complete(json(focus))
  await assert.rejects(p)
})

test('risk classifier uses only the current frame for click and text destinations', () => {
  for (const op of ['click', 'double', 'type']) {
    const body = request({
      ...options,
      image: 'current-frame',
      riskAction: { ...(op === 'type' ? text : click), op, image: 'private' },
      history: [{ image: 'private' }],
    })
    const content = body.input[0].content
    assert.deepEqual(content[1], {
      type: 'input_image',
      detail: 'original',
      image_url: 'data:image/jpeg;base64,current-frame',
    })
    assert.equal(content.length, 2)
    assert.equal(JSON.parse(content[0].text).width, options.width)
    assert.ok(!JSON.stringify(body.input).includes('private'))
    assert.equal(
      request({ ...options, riskAction: { ...click, op, image: 'private' } }).input[0].content.length,
      1,
    )
  }
})

test('key risk classification is text-only with a separate strict allow/review/deny protocol', async (t) => {
  for (const op of ['allow', 'review', 'deny', 'bogus']) {
    const h = harness(t),
      response = h.plan({
        riskAction: { ...tab, image: 'private' },
        app: 'Local',
        image: 'private',
        history: [{ ...tab, image: 'private', status: { image: 'private' } }],
        audiovisual: { summary: 'private' },
        context: [{ text: 'private' }],
      })
    const ws = await h.opened
    assert.equal(ws.request.input[0].content.length, 1)
    assert.equal(ws.request.input[0].content[0].type, 'input_text')
    assert.ok(!JSON.stringify(ws.request.input).includes('private'))
    assert.deepEqual(ws.request.text.format.schema.properties.action.properties.op.enum, [
      'allow',
      'review',
      'deny',
    ])
    ws.complete(JSON.stringify({ action: { op } }))
    if (op === 'bogus') await assert.rejects(response)
    else assert.deepEqual((await response).action, { op })
    assert.equal(h.callbacks.length, 0)
  }
})

test('single actions, workspace and sketch keep the original message shapes', async (t) => {
  for (const [extra, action] of [
    [{ batch: false }, click],
    [{ candidate: { name: 'example' } }, { op: 'wait' }],
    [{ workspace: { final: true } }, { op: 'desktop' }],
    [{ sketch: { base: { title: '', strokes: [] }, final: true } }, { op: 'wait', title: '', changes: [] }],
  ]) {
    const h = harness(t),
      deltas = []
    const response = h.plan({ ...extra, onDelta: (d) => deltas.push(d) })
    const ws = await h.opened
    const raw = JSON.stringify({ action })
    ws.delta(raw)
    ws.complete(raw)
    assert.deepEqual((await response).action, action)
    assert.deepEqual(deltas, [raw])
    assert.equal(h.callbacks.length, 0)
  }
})
