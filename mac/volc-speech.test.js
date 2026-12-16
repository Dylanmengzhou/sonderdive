import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { setImmediate as settle, setTimeout as delay } from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'
import { volcSpeech } from './volc-speech.js'

class Socket extends EventEmitter {
  readyState = 1
  bufferedAmount = 0
  packets = []
  send(data) {
    this.packets.push(data)
  }
  close() {
    this.readyState = 3
    this.emit('close')
  }
  terminate() {
    this.close()
  }
  receive(text, last = false) {
    const body = Buffer.from(JSON.stringify({ result: { text } }))
    const header = Buffer.from([0x11, last ? 0x93 : 0x91, 0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    header.writeInt32BE(last ? -1 : 1, 4)
    header.writeUInt32BE(body.length, 8)
    this.emit('message', Buffer.concat([header, body]))
  }
  get data() {
    return Buffer.concat(this.packets.slice(1).map((p) => gunzipSync(p.subarray(8))))
  }
  get request() {
    return JSON.parse(gunzipSync(this.packets[0].subarray(8))).request
  }
}

function fixture(t, opts = {}) {
  let send
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdin.resume()
  child.kill = () => {
    child.emit('close')
    return true
  }
  const sockets = [],
    events = [],
    logs = []
  const stream = volcSpeech((e) => events.push(e), {
    key: 'test',
    local: (callback) => {
      send = callback
      return child
    },
    connect: () => {
      const s = new Socket()
      sockets.push(s)
      return s
    },
    trace: (e) => logs.push(e),
    ...opts,
  })
  t.after(() => stream.kill())
  send({ event: 'ready' })
  const pcm = Buffer.alloc(65536)
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(i, 2 * i)
  stream.stdin.write(pcm)
  const begin = async (start = 100) => {
    send({ event: 'onset', startSample: start, endSample: start + 6144 })
    await settle()
    return sockets.at(-1)
  }
  const end = (text = '本地结果', start = 100) =>
    send({
      event: text ? 'final' : 'empty',
      text,
      startSample: start,
      endSample: start + 9350,
      flushing: true,
      audioMs: 200,
    })
  const finals = () => events.filter((e) => ['final', 'empty'].includes(e.event))
  return { stream, child, send, sockets, events, logs, pcm, begin, end, finals }
}

test('only VAD audio is sent. Fresh cloud partials can plan before a single corrected final', async (t) => {
  const f = fixture(t, { context: () => ({ lines: [{ role: 'user', text: '前面的记录' }], app: '便笺' }) })
  assert.deepEqual(f.sockets[0].packets, [])
  const ws = await f.begin()
  assert.deepEqual(JSON.parse(ws.request.corpus.context), {
    context_type: 'dialog_ctx',
    context_data: [{ text: '前面的记录' }],
    hotwords: [{ word: '便笺' }],
  })
  assert.deepEqual(ws.data, f.pcm.subarray(200, 12488))
  f.send({ event: 'partial', text: '草稿' })
  assert.equal(f.events.at(-1).speculative, true)
  ws.receive('看看')
  ws.receive('看看')
  f.send({ event: 'partial', text: '本地修订' })
  assert.equal(f.events.at(-1).text, '看看')
  assert.equal(f.events.at(-1).speculative, false)
  assert.equal(f.events.filter((e) => e.text === '看看').length, 1)
  f.send({ event: 'position', startSample: 100, endSample: 8292 })
  assert.equal(f.events.at(-1).endSample, 8292)
  f.end()
  assert.equal(f.events.at(-1).flushing, true)
  assert.deepEqual(f.finals(), [])
  assert.deepEqual(ws.data, f.pcm.subarray(200, 18900))
  assert.equal(ws.packets.at(-1)[1], 0x22)
  ws.receive('看看笔记', true)
  ws.receive('迟到的结果', true)
  assert.equal(f.finals().length, 1)
  assert.equal(f.finals()[0].provider, 'volcengine')
  assert.equal(f.finals()[0].text, '看看笔记')
  assert.equal(f.finals()[0].startSample, 100)
  assert.equal(f.finals()[0].endSample, 9450)
  assert.equal(f.logs.at(-1).localText, '本地结果')
  assert.equal(f.sockets.length, 2)
  assert.equal(f.sockets[1].packets.length, 0)
})

test('review audio gets no hints and an empty local result can be recovered', async (t) => {
  const f = fixture(t, {
    context: () => ({ review: true, app: '测试', lines: [{ role: 'user', text: '先前指令' }] }),
  })
  const ws = await f.begin()
  assert.equal(ws.request.corpus, undefined)
  ws.receive('确认')
  f.end('')
  assert.deepEqual(f.finals(), [])
  ws.receive('不确认', true)
  assert.equal(f.finals()[0].text, '不确认')
  assert.equal(f.finals()[0].allowHistory, false)
})

test('on transport failure, only the local final survives, no server hypothesis is promoted', async (t) => {
  const f = fixture(t)
  const ws = await f.begin()
  ws.receive('确认')
  ws.emit('error', Error('log nothing about credentials'))
  f.end('取消')
  ws.receive('确认', true)
  assert.deepEqual(
    f.finals().map((e) => [e.provider, e.text]),
    [['local', '取消']],
  )
  assert.ok(!JSON.stringify(f.logs).includes('credentials'))
  const next = await f.begin(12000)
  f.end('本机', 12000)
  next.receive('下一段', true)
  assert.equal(f.finals()[1].text, '下一段')
})

test('new speech supersedes a pending second pass and cannot inherit its timeout or text', async (t) => {
  const f = fixture(t)
  const first = await f.begin()
  f.end('前句')
  const second = await f.begin(11000)
  first.receive('过期', true)
  f.end('后句', 11000)
  second.receive('新的一句', true)
  assert.deepEqual(
    f.finals().map((e) => e.text),
    ['前句', '新的一句'],
  )
  assert.deepEqual(
    f.events.filter((e) => ['onset', 'final'].includes(e.event)).map((e) => e.event),
    ['onset', 'final', 'onset', 'final'],
  )
})

test('manual takeover and pause close pending streams without sending more audio', async (t) => {
  const f = fixture(t)
  const first = await f.begin()
  const size = first.data.length
  f.stream.cancelTurn()
  f.end()
  assert.equal(first.data.length, size)
  assert.equal(first.readyState, 3)
  const second = await f.begin(12000)
  f.end('', 12000)
  f.stream.kill()
  second.receive('过期', true)
  assert.equal(second.readyState, 3)
  assert.deepEqual(
    f.finals().map((e) => e.provider),
    ['local'],
  )
})

test('timeout is bounded even after EOF, with only one local result', async (t) => {
  const f = fixture(t, { finalTimeout: 10 })
  const ws = await f.begin()
  f.end()
  let closed = false
  f.stream.once('close', () => {
    closed = true
  })
  f.child.emit('close', 0)
  assert.equal(closed, false)
  await delay(30)
  ws.receive('过期', true)
  assert.equal(closed, true)
  assert.equal(f.finals().length, 1)
  assert.ok(f.logs.some((e) => e.reason === 'final_timeout'))
})

test('no key or blocked context never sends PCM, even if context finishes after cancellation', async (t) => {
  const pending = Promise.withResolvers()
  for (const options of [
    { key: null },
    {
      context: async () => {
        throw Error('blocked')
      },
    },
    { context: () => pending.promise },
  ]) {
    const f = fixture(t, options)
    await f.begin()
    if (f.sockets.length && f.logs.length === 0) {
      f.stream.cancelTurn()
      pending.resolve({})
    }
    await settle()
    f.end()
    assert.ok(f.sockets.every((ws) => !ws.packets.length))
    assert.equal(f.finals()[0].provider, 'local')
    assert.equal(f.finals()[0].allowHistory, false)
  }
})

test('unexpected timing or a credential echo from the server stops cloud recognition for only this turn', async (t) => {
  for (const invalid of ['position', 'echo']) {
    const f = fixture(t, { key: 'private-fixture-key' })
    const ws = await f.begin()
    if (invalid === 'position') f.send({ event: 'position', startSample: 100, endSample: 50000 })
    else ws.receive('private-fixture-key')
    assert.equal(ws.readyState, 3)
    assert.equal(ws.data.length, 6144 * 2)
    f.end()
    assert.equal(f.finals()[0].provider, 'local')
    assert.ok(!JSON.stringify([f.events, f.logs]).includes('private-fixture-key'))
  }
})

test('PCM packet extraction remains exact across a ring wrap when there is a long silent gap', async (t) => {
  const f = fixture(t)
  const bytes = 40 * 16000 * 2
  f.stream.stdin.write(Buffer.alloc(bytes - f.pcm.length - 6000))
  // A real VAD only reports onset after the pipe has delivered the samples.
  const received = Promise.withResolvers()
  f.child.stdin.on('data', (chunk) => {
    if (chunk === f.pcm) received.resolve()
  })
  f.stream.stdin.write(f.pcm)
  await received.promise
  const start = (bytes - 6000) / 2
  const ws = await f.begin(start)
  f.end('本机', start)
  assert.equal(ws.data.length, 9350 * 2)
  assert.deepEqual(ws.data, f.pcm.subarray(0, 9350 * 2))
  ws.receive('云端', true)
  assert.equal(f.finals()[0].provider, 'volcengine')
})

test('one more 64 ms watermark releases audio, and local captions can only speculate beyond cloud text', async (t) => {
  const f = fixture(t)
  const ws = await f.begin()
  f.send({ event: 'position', startSample: 100, endSample: 7268 })
  assert.deepEqual(ws.data, f.pcm.subarray(200, 14536))
  ws.receive('找一下')
  f.send({ event: 'partial', text: '找一些', speculative: false })
  f.send({ event: 'partial', text: '找一下', speculative: false })
  assert.equal(f.events.at(-1).provider, 'volcengine')
  f.send({ event: 'partial', text: '找一下会议', speculative: false })
  assert.equal(f.events.at(-1).speculative, true)
  assert.equal(f.events.at(-1).provider, 'local')
  ws.receive('找一下会议')
  assert.equal(f.events.at(-1).provider, 'volcengine')
  assert.equal(f.events.at(-1).speculative, false)
  f.end()
  ws.receive('找一下会议安排', true)
  assert.equal(f.finals()[0].text, '找一下会议安排')
})

test('speech end seals exactly the VAD range ahead of local flushing and preserves a fast server final', async (t) => {
  const f = fixture(t)
  const ws = await f.begin()
  const boundary = { startSample: 100, endSample: 9450, voiceEndSample: 8000, flushing: true }
  f.send({ event: 'position', ...boundary })
  assert.equal(ws.packets.at(-1)[1], 0x22)
  assert.deepEqual(ws.data, f.pcm.subarray(200, 18900))
  const count = ws.packets.length
  ws.receive('选中', true)
  ws.close()
  assert.deepEqual(f.finals(), [])
  f.send({ event: 'final', text: '选择', ...boundary })
  assert.equal(ws.packets.length, count)
  assert.equal(f.finals().length, 1)
  const out = f.finals()[0]
  assert.equal(out.text, '选中')
  assert.equal(out.voiceEndSample, boundary.voiceEndSample)
  assert.ok(out.voiceEndLagMs >= Math.floor((f.pcm.length / 2 - 8000) / 16))
  const log = f.logs.at(-1)
  assert.equal(log.localText, '选择')
  assert.equal(log.voiceEndLagMs, out.voiceEndLagMs)
})

test('an early cloud result cannot cross a conflicting local boundary', async (t) => {
  const f = fixture(t)
  const ws = await f.begin()
  f.send({ event: 'position', startSample: 100, endSample: 9200, flushing: true })
  ws.receive('不要采纳', true)
  f.end('后续本机文本')
  assert.equal(f.finals()[0].provider, 'local')
  assert.equal(f.finals()[0].text, '后续本机文本')
  assert.equal(f.finals()[0].voiceEndLagMs, undefined)
  assert.equal(f.logs.find((e) => e.event === 'asr_fallback').reason, 'clock')
})

test('the cloud timeout runs during local flush and cannot duplicate the fallback', async (t) => {
  const f = fixture(t, { finalTimeout: 12 })
  const ws = await f.begin()
  f.send({ event: 'position', startSample: 100, endSample: 9450, flushing: true })
  await delay(32)
  ws.receive('迟到', true)
  assert.equal(f.finals().length, 0)
  f.end('本机终稿')
  assert.equal(f.finals().length, 1)
  assert.equal(f.finals()[0].provider, 'local')
  assert.equal(f.finals()[0].text, '本机终稿')
})

test('local fallback timestamps the VAD speech tail independently of the final callback', async (t) => {
  const f = fixture(t, { key: null })
  await f.begin()
  const endSample = f.pcm.length / 2
  f.send({
    event: 'final',
    text: '本机',
    startSample: 100,
    endSample,
    voiceEndSample: endSample - 5760,
    flushing: true,
  })
  assert.ok(f.finals()[0].voiceEndLagMs >= 360)
  assert.equal(f.finals()[0].voiceEndLagMs, f.logs.at(-1).voiceEndLagMs)
})
