// Check the pixel and focus anchor across two different capture APIs.
// Nothing is clicked or typed. The only change comes from the fixture's pipe.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Bridge, root } from './bridge.js'

process.umask(0o077)
const directory = await mkdtemp(join(tmpdir(), 'terra-pin-'))
const bridge = new Bridge(true)
const fixture = spawn('mac/bin/fixture', ['--changing'], { cwd: root })
const events = []
createInterface({ input: fixture.stdout }).on('line', (v) => events.push(v))
const pid = fixture.pid
let recording = false
try {
  let token
  for (let i = 0; i < 60; i++) {
    const s = await bridge.ask('scene').catch(() => ({}))
    if (s.pid === pid && events.includes('ready')) {
      if (token === s.token && token) break
      token = s.token
      await sleep(350)
      continue
    }
    token = undefined
    await sleep(75)
  }
  assert.ok(pid && token)
  const binding = { pid, token }
  async function get(op, options = {}) {
    const s = await bridge.ask('scene')
    assert.ok(fixture.exitCode === null && s.pid === pid && s.token === token)
    const value = await bridge.ask(op, { ...options, ...binding })
    assert.ok(value.pid === pid && value.token === token)
    return value
  }
  async function pin() {
    for (let i = 0; i < 10; i++) {
      const { seq } = await get('videoFrame')
      try {
        const value = await get('pinFrame', { seq })
        assert.ok(value.seq === seq && value.snapshotID && value.image)
        return value
      } catch (error) {
        if (!['视频帧已过期', '视频帧已更新'].includes(error.message)) throw error
      }
    }
    throw Error('Could not bind a fresh frame')
  }
  recording = true
  await bridge.ask('recordStart', { directory })
  await sleep(500)
  await get('videoFrame')
  await sleep(500)
  const target = { x: 122, y: 244 }
  const original = await pin()
  const checked = await get('snapshot', { ...target, originalID: original.snapshotID, reviewCheck: true })
  console.log({
    review: checked.reason,
    attempts: checked.attempts,
    width: original.width,
    height: original.height,
  })
  const normal = await get('snapshot', { ...target, originalID: (await pin()).snapshotID })
  console.log({ unreviewed: normal.reason })
  const stale = await get('snapshot', { ...target, originalID: original.snapshotID })
  assert.equal(stale.reason, 'reference_replaced')
  const old = await pin()
  fixture.stdin.write('rotate')
  for (let i = 0; i < 30 && !events.some((e) => e.startsWith('rightmost:')); i++) await sleep(50)
  await sleep(300)
  const modified = await get('snapshot', { ...target, originalID: old.snapshotID, reviewCheck: true })
  console.log({ modified: modified.reason })
  assert.equal(modified.stable, false)
  assert.ok(['target_changed', 'frame_changed'].includes(modified.reason))
  assert.equal(checked.stable, true)
  assert.equal(normal.stable, true)
  assert.ok(!events.some((e) => e.startsWith('hit:')))
  console.log('PASS stream to snapshot, changed target rejected, no clicks')
} finally {
  if (recording) await bridge.ask('recordStop').catch(() => {})
  bridge.close()
  fixture.kill()
  await rm(directory, { recursive: true, force: true })
}
