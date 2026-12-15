// Launch an isolated, offline application. No OS application launch action is allowed.
import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { Bridge, root, speech } from './bridge.js'
import { Control } from './control.js'
import { Brain } from './brain.js'
import { runTurn } from './turn.js'
import { Dialog } from './dialog.js'
import { ReviewGate } from './review.js'
import { readKey } from '../terra.js'
const pcm = execFileSync(
  'voice/.venv/bin/python',
  [
    '-B',
    '-c',
    'import sys;sys.path.insert(0,"voice");from benchmark import synthesize;sys.stdout.buffer.write(synthesize(sys.argv[1]))',
    '确认执行',
  ],
  { cwd: root, timeout: 10000 },
)
const bridge = new Bridge(true)
const brain = new Brain(await readKey())
const fixture = spawn('mac/bin/chat-test', [], { cwd: root })
const events = []
createInterface({ input: fixture.stdout }).on('line', (line) => {
  events.push(line)
  console.log(line.split(':')[0])
})
const scope = (frame) => frame.pid === fixture.pid
const dialog = new Dialog()
const gate = new ReviewGate({
  dialog,
  trace: (e) => console.log(e.event, e.reviewId, e.source),
  show: () => {},
})
async function voiceReview(msg, signal) {
  assert.ok(scope(await bridge.ask('scene')))
  assert.ok(!events.some((e) => e.startsWith('sent:')))
  const cancel = new AbortController()
  const waiting = gate.request(msg, AbortSignal.any([signal, cancel.signal]))
  const transcript = Promise.withResolvers()
  let started = false
  const asr = speech((e) => {
    try {
      if (e.event === 'onset') {
        gate.onset()
        started = true
      } else if (e.event === 'final') {
        assert.ok(started)
        assert.equal(e.text, '确认执行')
        assert.ok(gate.final(e.text))
        transcript.resolve()
      } else if (e.event === 'empty') {
        gate.empty()
        transcript.reject(Error('Empty voice approval'))
      }
    } catch (error) {
      transcript.reject(error)
    }
  })
  asr.once('error', transcript.reject)
  asr.once('close', () => transcript.reject(Error('ASR closed before voice approval')))
  try {
    asr.stdin.end(Buffer.concat([pcm, Buffer.alloc(24000)]))
    const [receipt] = await Promise.all([waiting, transcript.promise])
    assert.equal(receipt.source, 'voice')
    assert.ok(receipt.reviewId != null)
    assert.equal(dialog.hold, undefined)
    assert.ok(scope(await bridge.ask('scene')))
    assert.ok(!events.some((e) => e.startsWith('sent:')))
    if (events.includes('draft:明天早上见')) confirmed = true
    return receipt
  } finally {
    cancel.abort()
    asr.kill()
  }
}
let confirmed = false
const control = new Control({
  bridge,
  brain,
  scope,
  apps: [],
  log: console.log,
  show: () => {},
  review: voiceReview,
})
async function speak(goal) {
  const result = await runTurn({
    control,
    dialog,
    goal,
    signal: AbortSignal.timeout(45000),
    trace: (e) => console.log(e.event, e.contextTurns ?? e.op ?? e.state ?? ''),
  })
  console.log(result)
}
try {
  await brain.warm()
  for (let i = 0; i < 35; i++) {
    try {
      if (scope(await bridge.ask('scene'))) break
    } catch {}
    await sleep(100)
  }
  assert.ok(scope(await bridge.ask('scene')))
  await speak('找到陈雨，然后给对方发条消息')
  assert.ok(dialog.question)
  assert.ok(events.includes('selected:陈雨'))
  assert.ok(!events.some((e) => e.startsWith('sent:')))
  dialog.boundary('manual')
  await sleep(5200)
  await speak('明天早上见')
  assert.ok(confirmed)
  assert.ok(
    events.filter((x) => x.startsWith('draft:')).every((x) => '明天早上见'.startsWith(x.slice(6))),
  )
  assert.deepEqual(
    events.filter((x) => x.startsWith('sent:')),
    ['sent:陈雨:明天早上见'],
  )
} finally {
  brain.close()
  fixture.kill()
  bridge.close()
}
