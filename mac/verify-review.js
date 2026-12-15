// Offline native review checks. Only the local AppKit fixture receives test input.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { Bridge, root } from './bridge.js'

const fixture = spawn('mac/bin/chat-test', [], { cwd: root })
const bridge = new Bridge(true)
const events = []
createInterface({ input: fixture.stdout }).on('line', (line) => events.push(line))
const pid = fixture.pid
let token

async function waitUntil(test, description) {
  for (let i = 0; i < 60; i++) {
    if (await test()) return
    await sleep(60)
  }
  throw Error('Fixture timeout: ' + description)
}

async function request(op, data = {}) {
  assert.ok(['snapshot', 'label', 'key', 'type'].includes(op))
  if (op === 'key') assert.ok(['backspace', 'cmd+f'].includes(data.key))
  if (op === 'label') assert.equal(data.text, '张伟')
  assert.ok(pid && fixture.exitCode === null && fixture.signalCode === null)
  const scene = await bridge.ask('scene', { pid })
  assert.ok(scene.pid === pid && scene.token === token, 'Fixture lost focus')
  const result = await bridge.ask(op, { ...data, pid, token })
  if (op === 'snapshot') assert.ok(result.pid === pid && result.token === token)
  return result
}

const frame = () => request('snapshot')
async function verify(original, target = {}) {
  assert.ok(Number.isSafeInteger(original.snapshotID), 'Rebuild mac/bin/terra before testing')
  const before = events.length
  const result = await request('snapshot', {
    ...target,
    reviewCheck: true,
    originalID: original.snapshotID,
  })
  await sleep(50)
  assert.equal(events.length, before, 'Verification must not change the fixture')
  assert.ok(result.attempts >= 0 && result.attempts <= 5)
  console.log(result.reason, result.attempts)
  return result
}

try {
  let readyToken
  await waitUntil(async () => {
    if (!pid || !events.includes('ready')) return false
    const scene = await bridge.ask('scene', { pid }).catch(() => null)
    if (scene?.pid !== pid || !scene.token) return false
    if (readyToken !== scene.token) {
      readyToken = scene.token
      await sleep(250)
      return false
    }
    token = scene.token
    return true
  }, 'foreground window')
  await request('label', { text: '张伟' })
  await waitUntil(() => events.includes('selected:张伟'), 'select contact')
  await request('type', { text: '61924' })
  await waitUntil(() => events.at(-1) === 'draft:61924', 'first draft')
  await sleep(200)

  let original = await frame()
  // ChatFixture's submit button is only a comparison patch. No click is dispatched.
  const target = { x: original.width - 63, y: original.height - 39 }
  let blinkObserved = false
  for (const delay of [340, 230, 375, 290]) {
    await sleep(delay)
    const check = await verify(original, target)
    assert.equal(check.stable, true, check.reason)
    assert.equal(check.reason, 'match')
    blinkObserved ||= check.image !== original.image || check.attempts > 1
    original = check
  }
  console.log('Focus unchanged, caret transition observed:', blinkObserved)
  assert.equal((await verify(original)).stable, true)
  const replaced = await verify(original)
  assert.equal(replaced.stable, false)
  assert.equal(replaced.reason, 'reference_replaced')

  // Same selection offset, different text away from the target. Comparing retry
  // samples to each other instead of to the original would incorrectly approve it.
  original = await frame()
  await request('key', { key: 'backspace' })
  await waitUntil(() => events.at(-1) === 'draft:6192', 'delete final character')
  await request('type', { text: '7' })
  await waitUntil(() => events.at(-1) === 'draft:61927', 'replacement draft')
  await sleep(150)
  const changed = await verify(original, target)
  assert.equal(changed.stable, false)
  assert.equal(changed.reason, 'frame_changed')
  assert.ok(changed.attempts > 1)

  original = await frame()
  await request('key', { key: 'cmd+f' })
  await sleep(180)
  const moved = await verify(original)
  assert.equal(moved.stable, false)
  assert.equal(moved.reason, 'focus_changed')
  assert.ok(!events.some((line) => line.startsWith('sent:')))
  console.log('PASS · native review checks, zero sends')
} finally {
  fixture.kill()
  bridge.close()
}
