import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { gunzipSync, gzipSync } from 'node:zlib'

// Replace both side-effecting imports before loading the protocol. Never
// pass a path to the real settings or instantiate a real client in this suite.
const source = new URL('./volc-protocol.js?offline', import.meta.url).href
const stubs = new Map([
  [
    'node:fs/promises',
    `export async function readFile(file) {
    if (typeof file?.fixture !== 'string') throw Error('Blocked non-fixture settings')
    return file.fixture
  }`,
  ],
  [
    'ws',
    `export default class SocketStub {
    constructor(url, options) { this.url = url; this.options = options }
  }`,
  ],
])
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL !== source || !stubs.has(specifier)) return next(specifier, context)
    const code = stubs.get(specifier)
    stubs.delete(specifier)
    return { url: 'data:text/javascript,' + encodeURIComponent(code), shortCircuit: true }
  },
})
const api = await import(source).finally(() => hooks.deregister())
assert.equal(stubs.size, 0, 'protocol mocks must both be installed')
const { audioPacket, configPacket, readPacket, readVolcKey, openVolc } = api
const marker = 'PRIVATE_FIXTURE'
const limit = 512 * 1024

function unpack(packet, type, encoding) {
  assert.ok(Buffer.isBuffer(packet))
  assert.deepEqual([...packet.subarray(0, 4)], [0x11, type, encoding, 0])
  assert.equal(packet.readUInt32BE(4), packet.length - 8)
  assert.deepEqual([...packet.subarray(8, 10)], [0x1f, 0x8b])
  return gunzipSync(packet.subarray(8))
}
const config = (input) => JSON.parse(unpack(configPacket(input), 0x10, 0x11).toString('utf8'))
const corpus = (input) => JSON.parse(config(input).request.corpus.context)

function uint32(n) {
  const data = Buffer.alloc(4)
  data.writeUInt32BE(n)
  return data
}

// Build provider frames independently of the client's packet encoder.
function response(value, { flags = 0, zipped = true, extra = false } = {}) {
  const raw = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))
  const body = zipped ? gzipSync(raw) : raw
  return Buffer.concat([
    Buffer.from([extra ? 0x12 : 0x11, 0x90 | flags, zipped ? 0x11 : 0x10, 0]),
    extra ? uint32(0x10203040) : Buffer.alloc(0),
    flags & 1 ? uint32(flags === 3 ? 0xfffffffe : 2) : Buffer.alloc(0),
    uint32(body.length),
    body,
  ])
}

test('PCM frames preserve binary samples, gzip lengths and the final-audio flag', () => {
  const pcm = Buffer.from([0, 0, 255, 127, 0, 128, 255, 255])
  assert.deepEqual(unpack(audioPacket(pcm), 0x20, 1), pcm)
  assert.deepEqual(unpack(audioPacket(pcm, true), 0x22, 1), pcm)
  assert.equal(unpack(audioPacket(Buffer.alloc(0), true), 0x22, 1).length, 0)
})

test('configuration declares mono 16 kHz PCM and omits empty recognition history', () => {
  const data = config()
  assert.deepEqual(Object.keys(data).sort(), ['audio', 'request', 'user'])
  assert.deepEqual(data.audio, { format: 'pcm', codec: 'raw', rate: 16000, bits: 16, channel: 1 })
  assert.deepEqual(Object.keys(data.user), ['uid'])
  assert.ok(data.user.uid && data.user.uid !== config().user.uid)
  assert.equal(data.request.model_name, 'bigmodel')
  assert.equal(data.request.result_type, 'full')
  assert.equal(data.request.corpus, undefined)
})

test('only approved text and word fields enter the JSON-encoded recognition context', () => {
  const data = config({
    context_data: [{ text: '查一下行程', activity: marker }],
    hotwords: [{ word: '哈尔滨', source: marker }],
    stats: { private: marker },
    screenshot: marker,
    request: { apiKey: marker },
  })
  assert.ok(!JSON.stringify(data).includes(marker))
  assert.deepEqual(JSON.parse(data.request.corpus.context), {
    context_type: 'dialog_ctx',
    context_data: [{ text: '查一下行程' }],
    hotwords: [{ word: '哈尔滨' }],
  })
  assert.deepEqual(corpus({ hotwords: [{ word: '鹭岛' }] }), { hotwords: [{ word: '鹭岛' }] })
})

test('context and vocabulary byte limits include JSON escaping, brackets and UTF-8', () => {
  const invalidContext = { message: 'invalid_context' }
  for (const [list, field, budget] of [
    ['context_data', 'text', 800],
    ['hotwords', 'word', 100],
  ]) {
    const bytes = (value) => Buffer.byteLength(JSON.stringify([{ [field]: value }]))
    const prefix = '汉字"'
    const value = prefix + 'a'.repeat(budget - bytes(prefix))
    assert.equal(bytes(value), budget)
    const input = { [list]: [{ [field]: value }] }
    assert.deepEqual(corpus(input)[list], input[list])
    assert.throws(() => configPacket({ [list]: [{ [field]: value + 'a' }] }), invalidContext)
    for (const invalid of [
      null,
      'not-an-array',
      Array(1),
      [null],
      [{}],
      [{ [field]: 1 }],
      [{ [field]: [marker] }],
      [{ [field]: '   ' }],
      [{ [field]: String.fromCharCode(0xd800) }],
    ]) {
      assert.throws(() => configPacket({ [list]: invalid }), invalidContext)
    }
  }
  const rows = Array.from({ length: 20 }, (_, i) => ({ text: String(i) }))
  assert.deepEqual(corpus({ context_data: rows }).context_data, rows)
  assert.throws(() => configPacket({ context_data: [...rows, { text: '21' }] }), invalidContext)
})

test('all response flags, optional signed sequences, extended headers and result shapes', () => {
  for (const flags of [0, 1, 2, 3]) {
    for (const zipped of [false, true]) {
      const item = { text: '  打开日历  ' }
      const result = flags % 2 ? [item, { text: 'unused' }] : item
      const code = [undefined, 0, 1000, 20000000][flags]
      assert.deepEqual(readPacket(response({ code, result }, { flags, zipped, extra: flags === 3 })), {
        text: '打开日历',
        last: flags >= 2,
      })
    }
  }
  assert.deepEqual(readPacket(response({ result: [] }, { flags: 2 })), { text: '', last: true })
})

test('provider errors preserve only their numeric code, never the diagnostic or transcript', () => {
  const raw = Buffer.from(marker)
  const error = Buffer.concat([
    Buffer.from([0x11, 0xf0, 0x10, 0]),
    uint32(45000001),
    uint32(raw.length),
    raw,
  ])
  assert.deepEqual(readPacket(error), { error: 'service_45000001' })
  const json = { code: 55000000, message: marker, result: { text: marker } }
  assert.deepEqual(readPacket(response(json, { flags: 3 })), { error: 'service_55000000' })
})

test('malformed provider codes cannot turn a failure into a final transcript', () => {
  for (const code of [null, '45000001', 1.25, Number.MAX_SAFE_INTEGER + 1]) {
    const packet = response({ code, result: { text: marker } }, { flags: 3 })
    assert.throws(() => readPacket(packet), { message: 'invalid_payload' })
  }
})

test('rejects malformed headers, wrong encodings, short or trailing data and oversized output', () => {
  const valid = response({ result: { text: 'OK' } })
  const changed = (index, byte) => {
    const copy = Buffer.from(valid)
    copy[index] = byte
    return copy
  }
  const cases = {
    invalid_packet: [null, 'text', Buffer.alloc(7), Buffer.alloc(limit + 1), changed(0, 0x21)],
    invalid_header: [changed(0, 0x10), Buffer.from([0x1f, 0x90, 0x10, 0, 0, 0, 0, 0])],
    invalid_response: [changed(1, 0x20), changed(1, 0x94), changed(2, 0x01), changed(2, 0x12)],
    invalid_length: [
      valid.subarray(0, -1),
      Buffer.concat([valid, Buffer.alloc(1)]),
      Buffer.from([0x11, 0x91, 0x10, 0, 0, 0, 0, 1]),
    ],
    invalid_text: [response({ result: { text: 42 } })],
    invalid_payload: [response(null), response([]), response({ result: { text: 'x'.repeat(limit) } })],
  }
  for (const [message, packets] of Object.entries(cases)) {
    for (const bad of packets) assert.throws(() => readPacket(bad), { message })
  }
})

test('malformed provider JSON and gzip use fixed diagnostics without echoing payloads', () => {
  for (const value of [marker, marker + '_B']) {
    for (const zipped of [false, true]) {
      assert.throws(() => readPacket(response(Buffer.from(value), { zipped })), {
        message: 'invalid_payload',
      })
    }
  }
  const bogusGzip = response(Buffer.from(marker), { zipped: false })
  bogusGzip[2] = 0x11
  assert.throws(() => readPacket(bogusGzip), { message: 'invalid_payload' })
})

const official = 'https://openspeech.bytedance.com'
const settings = (endpoint, apiKey = '  mock-speech  ') => ({
  fixture: JSON.stringify({ speech: { apiKey, model: { endpoint } }, providers: [{ apiKey: marker }] }),
})

test('only the official HTTPS speech configuration supplies credentials', async () => {
  const key = await readVolcKey(settings(official + '/api/v3/tts/unidirectional'))
  assert.equal(key, 'mock-speech')
  const bad = [
    settings('http://openspeech.bytedance.com'),
    settings('wss://openspeech.bytedance.com'),
    settings('blob:' + official + '/opaque'),
    settings(official + '.example.org'),
    settings(official + ':444'),
    settings(official + '@example.org'),
    settings('https://user@openspeech.bytedance.com'),
    settings('https://:password@openspeech.bytedance.com'),
    settings('https://user:password@openspeech.bytedance.com'),
    settings([official]),
    settings('not a URL ' + marker),
    settings(official, '   '),
    settings(official, 42),
    { fixture: JSON.stringify({ providers: [{ apiKey: marker }] }) },
    { fixture: marker + ' broken settings' },
    {}, // Simulated read failure.
  ]
  for (const file of bad) {
    await assert.rejects(readVolcKey(file), { message: 'Sonder 未配置火山语音密钥' })
  }
})

test('mocked speech transport uses the fixed secure socket, bounded payload and no redirects', () => {
  const { url, options } = openVolc('mock-speech')
  assert.equal(url, 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async')
  assert.equal(options.followRedirects, false)
  assert.equal(options.perMessageDeflate, false)
  assert.ok(options.handshakeTimeout > 0 && options.handshakeTimeout <= 5000)
  assert.equal(options.maxPayload, limit)
  const headers = options.headers
  assert.equal(headers['X-Api-Key'], 'mock-speech')
  assert.equal(headers['X-Api-Resource-Id'], 'volc.seedasr.sauc.duration')
  assert.equal(headers['X-Api-Sequence'], '-1')
  assert.ok(headers['X-Api-Connect-Id'])
  assert.equal(headers['X-Api-Connect-Id'], headers['X-Api-Request-Id'])
  assert.notEqual(headers['X-Api-Connect-Id'], openVolc('mock-speech').options.headers['X-Api-Connect-Id'])
})
