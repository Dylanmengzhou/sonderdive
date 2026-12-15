import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once, EventEmitter } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { Bridge, root, speech } from './bridge.js'
import { Control } from './control.js'
import { Brain } from './brain.js'
import { readKey } from '../terra.js'
const bridge = new Bridge(true)
const brain = new Brain(await readKey())
const events = new EventEmitter()
const asr = speech((e) => events.emit(e.event, e.text))
const fixture = spawn('mac/bin/fixture', [], { cwd: root })
const hits = []
createInterface({ input: fixture.stdout }).on('line', (line) => {
  if (line.startsWith('hit:')) hits.push({ title: line.slice(4), time: performance.now() })
})
const wait = (event) => once(events, event, { signal: AbortSignal.timeout(10000) })
const log = ({image, ...e}) => console.log(JSON.stringify(e))
const scope = (s) => s.pid === fixture.pid
const control = new Control({
  bridge,
  brain,
  apps: [],
  show: () => {},
  review: async () => {
    assert.ok(scope(await bridge.ask('scene')))
    log({ review: 'isolated fixture only' })
  },
  scope,
  log,
})
try {
  const ready = wait('ready')
  await brain.warm()
  await ready
  for (let n = 0; n < 20; n++) {
    try {
      if (scope(await bridge.ask('scene'))) break
    } catch {}
    await sleep(100)
  }
  assert.ok(scope(await bridge.ask('scene')))
  for (const [phrase, title] of [
    ['点击厨房', '厨房'],
    ['帮我把阳台的灯打开', '阳台'],
  ]) {
    const pcm = execFileSync(
      'voice/.venv/bin/python',
      [
        '-c',
        'import sys;sys.path.insert(0,"voice");from benchmark import synthesize;sys.stdout.buffer.write(synthesize(sys.argv[1]))',
        phrase,
      ],
      { cwd: root },
    )
    const started = performance.now()
    const final = wait('final')
    const stream = Buffer.concat([pcm, Buffer.alloc(22000)])
    const send = (async () => {
      for (let i = 0; i < stream.length; i += 640) {
        await sleep(Math.max(0, started + i / 32 - performance.now()))
        asr.stdin.write(stream.subarray(i, i + 640))
      }
    })()
    const [goal] = await final
    const end = started + pcm.length / 32
    log({ phrase, goal, asrMs: Math.round(performance.now() - end) })
    assert.ok(goal.includes(title))
    const result = await control.run(goal, AbortSignal.timeout(23000))
    await send
    const hit = hits.at(-1)
    assert.equal(hit?.title, title)
    log({ hit: hit.title, fromAudioEndMs: Math.round(hit.time - end), result })
  }
} finally {
  brain.close()
  fixture.kill()
  bridge.close()
  asr.kill()
}
