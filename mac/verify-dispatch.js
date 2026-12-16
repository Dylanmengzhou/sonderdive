// A real streamed desktop request. All reads and writes are bound to one
// private, offline test window. No Return, click, other text or open allowed.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { readKey } from '../terra.js'
import { Brain } from './brain.js'
import { Control } from './control.js'
import { FrameRing } from './frames.js'
import { RiskPool } from './dispatch.js'
import { Bridge, root } from './bridge.js'

process.umask(0o077)
const secret = await readKey()
const brain = new Brain(secret)
const risk = new RiskPool(() => new Brain(secret))
const native = new Bridge(true)
const fixture = spawn('mac/bin/chat-test', ['--events'], { cwd: root })
const signal = AbortSignal.timeout(45000)
const directory = await mkdtemp(join(tmpdir(), 'terra-stream-test-'))
const receipts = [],
  events = []
let token,
  recording = false,
  typed = false,
  shortcut = false,
  frames
const scope = (f) =>
  fixture.pid &&
  fixture.exitCode === null &&
  !fixture.signalCode &&
  f.pid === fixture.pid &&
  (!token || f.token === token)
createInterface({ input: fixture.stdout }).on('line', (line) => receipts.push(line))
async function scene() {
  const current = await native.ask('scene')
  assert.ok(scope(current), 'Lost test window')
  return current
}
const bridge = {
  async ask(op, args = {}) {
    const current = await scene()
    if (op === 'front' || op === 'scene') return current
    const binding = { pid: fixture.pid, token }
    if (['videoFrame', 'snapshot', 'pinFrame'].includes(op)) {
      const data = await native.ask(op, { ...args, ...binding })
      assert.ok(scope(data))
      await scene()
      return data
    }
    assert.equal(args.pid, fixture.pid)
    assert.equal(args.token, token)
    if (op === 'key' && args.key === 'cmd+f' && !shortcut) {
      shortcut = true
      return native.ask(op, { key: args.key, ...binding })
    }
    if (op === 'type' && args.text === '雨' && !typed && shortcut) {
      for (let i = 0; i < 25 && !receipts.includes('focused'); i++) await sleep(10, undefined, { signal })
      assert.ok(receipts.includes('focused'), 'Search focus not acknowledged')
      await scene()
      typed = true
      return native.ask(op, { text: args.text, ...binding })
    }
    throw Error('Disallowed fixture operation: ' + op)
  },
}
function trace({ event, turn, op, index, count, ms, seq, reason, verdict, beforeEnd, action, changed }) {
  const entry = {
    event,
    turn,
    op,
    index,
    count,
    ms,
    seq,
    reason,
    verdict,
    beforeEnd,
    changed,
    expectedText: op === 'type' && action ? action.text === '雨' : undefined,
    typedLength: action?.text?.length,
  }
  events.push(entry)
  console.log(JSON.stringify(entry))
}
try {
  await brain.warm()
  for (let i = 0; i < 80; i++) {
    if (receipts.includes('ready') && scope(await native.ask('scene').catch(() => ({})))) break
    await sleep(60, undefined, { signal })
  }
  token = (await scene()).token
  assert.ok(token)
  assert.ok((await native.ask('label', { pid: fixture.pid, token, text: '陈雨' })).pressed)
  await sleep(300, undefined, { signal })
  assert.ok(receipts.includes('selected:陈雨'))
  await scene()
  recording = true
  await native.ask('recordStart', { directory })
  frames = new FrameRing({ bridge, trace, scope })
  frames.start()
  assert.ok(await frames.refresh())
  const control = new Control({
    bridge,
    frames,
    brain,
    risk,
    apps: [],
    show() {},
    scope,
    log: trace,
    review: () => {
      throw Error('Unexpected request for approval')
    },
  })
  const goal = process.argv.includes('--unquoted')
    ? '请按 Command+F，然后在搜索框输入雨这一个字。不要回车，不要点任何地方，告诉我列表里匹配的名字。'
    : '请按 Command+F，然后在搜索框输入「雨」。不要回车，不要点任何地方，告诉我列表里匹配的名字。'
  await control.run(goal, signal)
  assert.ok(receipts.includes('focused') && receipts.includes('query:雨'))
  assert.ok(!receipts.some((e) => e.startsWith('draft:') || e.startsWith('sent:')))
  const first = events.find((e) => e.event === 'dispatch')
  const end = events.find((e) => e.event === 'stream_end' && e.turn === first.turn)
  assert.ok(
    first.op === 'key' && end && events.indexOf(first) < events.indexOf(end),
    'First action did not precede stream completion',
  )
  assert.ok(events.some((e) => e.event === 'risk_verdict' && e.op === 'type' && e.verdict === 'allow'))
  assert.ok(events.some((e) => e.event === 'response_observed' && e.changed))
  console.log(
    JSON.stringify({
      pass: true,
      streamCount: end.count,
      dispatchMs: first.ms,
      streamEndMs: end.ms,
      pinned: events.filter((e) => e.event === 'stream_frame').length,
      searchAcknowledged: true,
    }),
  )
} finally {
  frames?.stop()
  risk.close()
  brain.close()
  if (recording) await native.ask('recordStop').catch(() => {})
  native.close()
  fixture.kill()
  await rm(directory, { recursive: true, force: true })
}
