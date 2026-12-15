import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, statSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Dialog } from './dialog.js'
import { Control } from './control.js'
import { request } from './brain.js'
import { runTurn } from './turn.js'
import { createAudit } from './audit.js'
import { Archive } from './archive.js'

function setup(actions) {
  const dialog = new Dialog(),
    wire = [],
    events = [],
    calls = [],
    reviews = []
  const trace = (event) => events.push(event)
  const control = new Control({
    bridge: {
      async ask(op) {
        calls.push(op)
        return {
          app: 'Example',
          pid: 1,
          token: 'x',
          image: 'example',
          bundle: 'example',
          width: 640,
          height: 480,
          stable: true,
        }
      },
    },
    apps: [],
    show() {},
    log: trace,
    review: async (msg) => reviews.push(msg),
    brain: {
      async plan(params) {
        wire.push(JSON.parse(request(params).input[0].content[0].text))
        const action = actions.shift()
        if (action instanceof Error) throw action
        assert.ok(action)
        return { action: { review: false, ...action } }
      },
    },
  })
  const run = (goal) => runTurn({ goal, control, dialog, signal: AbortSignal.timeout(3000), trace })
  return { run, dialog, calls, wire, events, reviews }
}

test('keeps the complete task through long pauses, manual takeover and prior failures', async () => {
  const { run, dialog, wire } = setup([
    { op: 'click', x: 5, y: 5 },
    { op: 'done', text: '总计 347' },
    Error('timed out'),
    { op: 'done', text: '仍为 347' },
  ])
  await run('算出总计')
  dialog.boundary('manual')
  dialog.resume()
  await assert.rejects(run('复查'), { message: 'timed out' })
  await run('刚才那个结果是多少')
  const prior = wire.at(-1).context
  assert.equal(prior[0].text, '算出总计')
  assert.equal(prior[0].activity[0].op, 'click')
  assert.equal(prior[0].activity[0].app, 'Example')
  assert.equal(prior[1].boundary, 'manual')
  assert.equal(prior[1].text, '总计 347')
  assert.equal(prior.at(-1).kind, 'failed')
  assert.ok(!JSON.stringify(prior).includes('"x":5'))
  assert.equal(dialog.turns, 3)
})

test('does not forget prior turns or reuse authorization. A user reset clears context.', async () => {
  const { run, wire, dialog } = setup([{ op: 'done', text: '完成' }])
  for (let i = 0; i < 14; i++) await run('向上滚动')
  await run('继续')
  assert.equal(wire[0].context.length, 28)
  assert.equal(wire[0].context[0].activity[0].op, 'scroll')
  assert.equal(dialog.turns, 15)
  dialog.clear()
  assert.deepEqual(dialog.input('新话题'), [])
  assert.equal(dialog.turns, 1)
})
test('long history stays available by index without unbounded requests', async () => {
  const { run, dialog, wire } = setup([
    { op: 'recall', index: 1 },
    { op: 'done', text: '已找到' },
  ])
  for (let i = 0; i < 64; i++) dialog.input('记录' + i + '。'.repeat(555))
  await run('第二条')
  assert.ok(wire[0].earlier.count > 1)
  assert.equal(wire[1].history[0].entry.text, dialog.lines[1].text)
})
test('an earlier reported value requires separate review before reuse', async () => {
  const { run, reviews, calls } = setup([
    { op: 'done', text: '结果为 645' },
    { op: 'type', text: '645' },
    { op: 'done', text: '已输入' },
  ])
  await run('计算小计')
  await run('把上一个结果填写到这里')
  assert.equal(reviews.length, 1)
  assert.ok(reviews[0].includes('645'))
  assert.equal(calls.filter((c) => c === 'type').length, 1)
})
test('a repeated question gets one bounded reconsideration using the actual answer', async () => {
  const q = { op: 'ask', text: '选择哪一天？' }
  const { run, events, wire } = setup([q, q, { op: 'done', text: '周三' }])
  await run('打开周视图')
  await run('周三')
  assert.ok(events.some((e) => e.event === 'reconsider_question'))
  assert.equal(wire.at(-1).goal, '周三')
  assert.equal(wire.at(-1).context.at(-1).text, q.text)
})
test('private evidence tree, Unicode, rotation, playable PCM and replay escaping', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'terra-tests-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const secret = 'unique-secret-token'
  const write = createAudit({ dir, secret, limit: 160 })
  write(1, { event: 'launch' })
  write(2, {
    event: 'decision',
    image: 'not-in-log',
    headers: { authorization: secret },
    text: '测试' + secret,
  })
  const file = join(dir, 'voice.jsonl')
  const raw = readFileSync(file, 'utf8')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.ok(!raw.includes(secret) && !raw.includes('not-in-log'))
  assert.ok(raw.includes('测试'))
  assert.ok(statSync(join(dir, 'voice.1.jsonl')).size > 0)
  const archive = new Archive({ base: dir, secret })
  archive.audio(Buffer.alloc(32000, 7))
  archive.audio(Buffer.alloc(650, 8))
  archive.event(1, { event: 'utterance', text: '</script><img id="test">', contextTurns: 2 })
  const html = await archive.finish()
  const wav = readFileSync(join(archive.directory, 'mic.wav'))
  assert.equal(wav.readUInt32LE(40), 32650)
  assert.equal(wav.length, 32694)
  assert.equal(wav.at(-1), 8)
  assert.equal(statSync(html).mode & 0o777, 0o600)
  assert.ok(!readFileSync(html, 'utf8').includes('</script><img id="test">'))
})
