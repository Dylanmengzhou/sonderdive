// Real-time playback into local ASR. No microphone, screen capture or final planner.
// --semantic sends just one synthetic fragment to Terra for a navigation decision.
// The streaming component only receives the capability for the current trial.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { Bridge, root, speech } from './bridge.js'
import { SpeechStream } from './stream.js'
import { readKey } from '../terra.js'
import { Brain } from './brain.js'

const calculator = 'com.apple.calculator'
const planner = process.argv.includes('--semantic') ? new Brain(await readKey()) : undefined
const openPhrase = planner
  ? '请用计算器帮我计算五百加上八十再减去三十的结果是多少'
  : '打开计算器然后帮我算一下三百二十一加六十四等于多少'
const searchPhrase = '搜索今天下午三点到五点之间的天气预报和空气质量'

function synthesize(phrase) {
  return execFileSync(
    'voice/.venv/bin/python',
    [
      '-B',
      '-c',
      'import sys;sys.path.insert(0,"voice");from benchmark import synthesize;sys.stdout.buffer.write(synthesize(sys.argv[1]))',
      phrase,
    ],
    { cwd: root, timeout: 15000 },
  )
}
const audio = new Map([openPhrase, searchPhrase].map((p) => [p, synthesize(p)]))

// Restore an existing process by PID only. Never launch an app as cleanup.
function workspace(source) {
  return execFileSync('/usr/bin/swift', ['-e', 'import AppKit\n' + source], {
    cwd: root,
    timeout: 20000,
    encoding: 'utf8',
  }).trim()
}
const wasRunning =
  workspace(
    'print(!NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.calculator").isEmpty)',
  ) !== 'false'
const bridge = new Bridge(true)
let originalPID, calculatorPID, fixture
const lines = []
const round = Math.round

async function until(test, message, timeout = 4000) {
  const deadline = performance.now() + timeout
  while (performance.now() < deadline) {
    if (await test()) return
    await sleep(16)
  }
  throw Error(message)
}

async function startFixture() {
  fixture = spawn('mac/bin/chat-test', [], { cwd: root })
  let failed = false
  fixture.on('error', () => {
    failed = true
  })
  createInterface({ input: fixture.stdout }).on('line', (line) => lines.push(line))
  await until(async () => {
    assert.ok(!failed && fixture.exitCode === null, 'Offline fixture unavailable')
    return lines.includes('ready') && (await bridge.ask('front')).pid === fixture.pid
  }, 'Offline fixture did not reach foreground')
}

async function trial(phrase, expected, apps) {
  const pcm = audio.get(phrase)
  const track = Buffer.concat([pcm, Buffer.alloc(32000)])
  const duration = pcm.length / 32 // 16 kHz, mono Int16
  const scope =
    expected === 'open'
      ? (front) => front.bundle === calculator && front.pid === calculatorPID
      : (front) => front.pid === fixture.pid && fixture.exitCode === null
  const log = []
  let started, actionAt, observedAt, onsetAt, finalAt, firstPartial, transcript, receipt, denied
  const elapsed = () => performance.now() - started
  const restricted = {
    async ask(op, args = {}) {
      if (op === 'front' || op === 'scene') {
        const front = await bridge.ask(op)
        if (op === 'front' && expected === 'open' && scope(front)) observedAt ??= elapsed()
        return front
      }
      if (op !== expected || actionAt !== undefined || finalAt !== undefined) {
        denied = true
        throw Error('Unexpected operation blocked')
      }
      actionAt = elapsed()
      if (op === 'open') {
        assert.equal(args.appID, calculator)
        const result = await bridge.ask('open', { appID: calculator })
        assert.ok(Number.isSafeInteger(result.pid) && result.pid > 0)
        calculatorPID = result.pid
        // Launch callback alone does not prove the focus transition.
        await until(async () => scope(await bridge.ask('front')), 'Foreground PID did not switch')
        observedAt = elapsed()
        return result
      }
      assert.equal(op, 'focusSearch')
      const scene = await bridge.ask('scene')
      assert.ok(scope(scene) && args.pid === fixture.pid && args.token === scene.token)
      const result = await bridge.ask('focusSearch', { pid: fixture.pid, token: scene.token })
      console.log('Native search', result)
      assert.equal(result.focused, true, result.reason)
      assert.equal(result.alreadyFocused, false)
      observedAt = elapsed()
      return result
    },
  }
  const stream = new SpeechStream({
    bridge: restricted,
    apps,
    scope,
    planner,
    show: () => {},
    trace: (e) => log.push({ event: e.event, op: e.op, ms: round(elapsed()) }),
  })
  const ready = Promise.withResolvers()
  const done = Promise.withResolvers()
  const asr = speech((e) => {
    try {
      if (e.event === 'ready') return ready.resolve()
      if (e.event === 'onset') {
        assert.equal(onsetAt, undefined, 'Unexpected second utterance')
        onsetAt = elapsed()
        stream.begin()
      } else if (e.event === 'partial') {
        assert.ok(onsetAt !== undefined && finalAt === undefined)
        firstPartial ??= elapsed()
        Promise.resolve(stream.partial(e)).catch(done.reject)
      } else if (e.event === 'final') {
        finalAt = elapsed()
        transcript = e.text
        done.resolve(stream.finish(e.text))
      } else if (e.event === 'empty') done.reject(Error('Empty ASR result'))
    } catch (error) {
      done.reject(error)
    }
  })
  function fail(error) {
    ready.reject(error)
    done.reject(error)
  }
  asr.once('error', fail)
  asr.once('close', () => fail(Error('Local ASR stopped')))
  const timer = setTimeout(() => fail(Error('Local ASR timed out')), duration + 15000)
  const controller = new AbortController()
  try {
    const playback = ready.promise.then(async () => {
      started = performance.now()
      // Deliver a block only once all its samples would have reached the mic.
      for (let i = 0; i < track.length; i += 640) {
        const end = Math.min(i + 640, track.length)
        await sleep(Math.max(0, end / 32 - elapsed()), undefined, { signal: controller.signal })
        asr.stdin.write(track.subarray(i, end))
      }
    })
    ;[receipt] = await Promise.all([done.promise, playback])
    const success = log.find((e) => e.event === 'early_executed' && e.op === expected)
    console.log(
      JSON.stringify({
        phrase,
        transcript,
        expected,
        onsetMs: round(onsetAt),
        firstPartialMs: round(firstPartial),
        firstActionMs: round(actionAt),
        verifiedMs: round(observedAt),
        wavEndMs: round(duration),
        beforeWavEndMs: round(duration - observedAt),
        finalMs: round(finalAt),
        receipt: Boolean(receipt),
        events: log,
      }),
    )
    assert.equal(transcript, phrase)
    assert.ok(firstPartial >= onsetAt && finalAt >= firstPartial)
    assert.ok(!denied && success && actionAt >= firstPartial)
    assert.ok(
      observedAt >= actionAt && observedAt < duration && observedAt < finalAt,
      'Native action did not complete before the end of speech',
    )
    assert.ok(success.ms < duration)
    assert.ok(scope(await bridge.ask('front')))
    assert.equal(receipt.length, 1)
    if (planner && expected === 'open')
      assert.ok(log.some((e) => e.event === 'early_decision' && e.op === 'open'))
  } finally {
    clearTimeout(timer)
    controller.abort()
    stream.cancel('test')
    asr.kill()
  }
}

try {
  originalPID = (await bridge.ask('front')).pid
  assert.ok(Number.isSafeInteger(originalPID) && originalPID > 0)
  const apps = (await bridge.ask('catalog')).apps.filter((app) => app.id === calculator)
  assert.equal(apps.length, 1, 'Calculator is not uniquely registered')
  // Start from a different foreground PID even when Calculator was already focused.
  await startFixture()
  await sleep(420)
  const scene = await bridge.ask('scene')
  assert.equal(scene.pid, fixture.pid)
  const selected = await bridge.ask('label', { text: '陈雨', pid: fixture.pid, token: scene.token })
  assert.equal(selected.pressed, true)
  await until(() => lines.includes('selected:陈雨'), 'Message field was not focused')
  if (!planner) await trial(searchPhrase, 'focusSearch', [])
  assert.ok(!lines.some((line) => line.startsWith('sent:') || line.startsWith('draft:')))
  await trial(openPhrase, 'open', apps)
} finally {
  try {
    planner?.close()
    fixture?.kill()
    if (!wasRunning && calculatorPID) {
      workspace(
        'if let app = NSRunningApplication(processIdentifier: ' +
          calculatorPID +
          '), app.bundleIdentifier == "com.apple.calculator" { app.terminate() }',
      )
    }
  } finally {
    try {
      if (Number.isSafeInteger(originalPID) && originalPID > 0) {
        workspace('NSRunningApplication(processIdentifier: ' + originalPID + ')?.activate()')
        await until(
          async () => (await bridge.ask('front')).pid === originalPID,
          'Original app not restored',
        )
      }
    } finally {
      bridge.close()
    }
  }
}
