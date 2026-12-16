// One synthetic Mandarin command, a private temporary capture, and a real Terra turn.
// The native microphone, recordings from previous runs and user windows are never model inputs.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { readKey } from '../terra.js'
import { AVInput } from './av.js'
import { FrameRing } from './frames.js'
import { RiskPool } from './dispatch.js'
import { Brain } from './brain.js'
import { Bridge, root, speech } from './bridge.js'
import { Control, localAction } from './control.js'
import { Dialog } from './dialog.js'
import { runTurn } from './turn.js'

process.umask(0o077)
const live = process.argv.includes('--live')
let fullEvidence, firstPlanMs, summaryMs
const changing = process.argv.includes('--changing')
const phrase = changing ? '请帮我点击最右边的按钮' : '帮我把阳台的灯打开'
let expected = changing ? null : '阳台'
const pcm = execFileSync(
  'voice/.venv/bin/python',
  [
    '-B',
    '-c',
    'import sys;sys.path.insert(0,"voice");from benchmark import synthesize;sys.stdout.buffer.write(synthesize(sys.argv[1]))',
    phrase,
  ],
  { cwd: root, timeout: 15000 },
)
const key = await readKey()
const risk = new RiskPool(() => new Brain(key))
const brain = new Brain(key)
let frames
const directory = await mkdtemp(join(tmpdir(), 'terra-av-'))
const cancel = new AbortController()
const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(120000)])
const abort = (reason) => cancel.abort(reason instanceof Error ? reason : Error('AV test interrupted'))
const stopped = new Promise((_, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), { once: true })
})
process.on('SIGINT', abort)
process.on('SIGTERM', abort)
let bridge,
  fixture,
  asr,
  av,
  recording = false
let frameCount = 0,
  planCount = 0,
  verifiedImage,
  onsetAt,
  finalAt,
  began,
  evidence
const hits = []
const ms = () => Math.round(performance.now() - began)
const log = (data) => console.log(JSON.stringify(data))
// Explicit allowlist: never print raw frames, screen descriptions, or native metadata.
function trace({ event, op, modelMs, turn, reason, afterSpeechMs, beforeFinal, visual }) {
  log({ event, op, modelMs, turn, reason, afterSpeechMs, beforeFinal, visual })
}
function scope(frame) {
  return (
    !!fixture?.pid && fixture.exitCode === null && fixture.signalCode === null && frame?.pid === fixture.pid
  )
}
function check(frame) {
  signal.throwIfAborted()
  if (!scope(frame)) {
    abort(Error('Foreground changed outside the test fixture'))
    signal.throwIfAborted()
  }
  return frame
}
const front = async () => check(await bridge.ask('scene'))
const sensorBridge = {
  async ask(op, args = {}) {
    if (op === 'front' || op === 'scene') return check(await bridge.ask(op))
    assert.equal(op, 'videoFrame')
    await front()
    const frame = check(await bridge.ask('videoFrame', { ...args, pid: fixture.pid }))
    await front()
    frameCount++
    return frame
  },
}
const controlBridge = {
  async ask(op, args = {}) {
    if (op === 'front' || op === 'scene') return check(await bridge.ask(op))
    assert.ok(['pinFrame', 'snapshot', 'click', 'double'].includes(op), 'Disallowed fixture operation')
    assert.equal(args.pid, fixture.pid)
    const current = await front()
    if (op === 'click' || op === 'double') {
      assert.ok(current.token && current.token === args.token)
      return bridge.ask(op, { pid: fixture.pid, token: current.token, x: args.x, y: args.y })
    }
    const frame = check(await bridge.ask(op, { ...args, pid: fixture.pid }))
    assert.ok(frame.token === current.token && frame.image, 'Unverified fixture snapshot')
    verifiedImage = frame.image
    return frame
  },
}
const checkedBrain = {
  async plan(params) {
    check(params)
    assert.ok(verifiedImage && params.image === verifiedImage, 'Unverified image blocked')
    assert.ok((await front()).token === params.token, 'Window identity changed')
    if (++planCount === 1) {
      const input = params.audiovisual
      assert.ok(frameCount > 0 && input?.frames > 0, 'No verified live video in the first Terra plan')
      assert.ok(input.samples > 0, 'No audio samples in the first Terra plan')
      assert.ok((live && input.pending) || input.summary?.trim(), 'Missing MiniCPM submission')
      firstPlanMs = ms()
      evidence = { frames: input.frames, samples: input.samples, summaryChars: input.summary?.length ?? 0 }
      log({ event: 'first_plan', ...evidence, ms: firstPlanMs })
    }
    return brain.plan(params)
  },
}

async function run() {
  bridge = new Bridge(true)
  bridge.on('event', (e) => {
    if (e.event === 'recordError') abort(Error('Screen recording failed'))
  })
  const ready = Promise.withResolvers(),
    final = Promise.withResolvers()
  av = new AVInput({ bridge: sensorBridge, trace, scope })
  asr = speech((e) => {
    try {
      if (signal.aborted) return
      if (e.event === 'ready') ready.resolve()
      if (e.event === 'onset') {
        assert.ok(began && onsetAt === undefined)
        onsetAt = ms()
        Promise.resolve(av.begin(1, e)).catch(abort)
      }
      if (e.event === 'position') av.advance(e)
      if (e.event === 'empty') abort(Error('Synthetic speech was empty'))
      if (e.event === 'final') {
        assert.ok(onsetAt !== undefined && finalAt === undefined)
        finalAt = ms()
        final.resolve(e)
      }
    } catch (error) {
      abort(error)
    }
  })
  asr.once('error', abort)
  asr.once('exit', () => abort(Error('Local ASR exited')))
  await Promise.all([av.warm(), brain.warm(), ready.promise])
  log({ event: 'models_ready' })
  fixture = spawn('mac/bin/fixture', changing ? ['--changing'] : [], { cwd: root })
  fixture.once('error', abort)
  fixture.once('exit', () => abort(Error('Fixture exited')))
  const visible = Promise.withResolvers()
  createInterface({ input: fixture.stdout }).on('line', (line) => {
    if (line === 'ready') visible.resolve()
    if (line.startsWith('rightmost:')) expected = line.slice(10)
    if (line.startsWith('hit:')) hits.push({ title: line.slice(4), ms: ms() })
  })
  await visible.promise
  for (let i = 0; i < 60; i++) {
    if (scope(await bridge.ask('scene').catch(() => null))) break
    await sleep(50, undefined, { signal })
  }
  await front()
  log({ event: 'fixture_ready' })
  frames = new FrameRing({ bridge: sensorBridge, scope, trace })
  const control = new Control({
    frames,
    risk,
    brain: checkedBrain,
    bridge: controlBridge,
    apps: [],
    scope,
    show: () => {},
    log: trace,
    review: async () => {
      await front()
    },
  })
  await front()
  recording = true
  const start = await bridge.ask('recordStart', { directory })
  assert.ok(start.displays.length > 0)
  await front()
  // Allow the native capture pipeline to supply its initial frame before
  // playing speech, as when someone waits for the listening indicator.
  await sensorBridge.ask('videoFrame')
  frames.start()
  const audio = Buffer.concat([pcm, Buffer.alloc(32000)])
  began = performance.now()
  const playback = async () => {
    for (let i = 0; i < audio.length; i += 640) {
      const end = Math.min(i + 640, audio.length)
      await sleep(Math.max(0, began + end / 32 - performance.now()), undefined, { signal })
      const chunk = audio.subarray(i, end)
      if (changing && i === 32000) fixture.stdin.write('rotate')
      av.audio(chunk)
      asr.stdin.write(chunk)
    }
  }
  const turn = final.promise.then((e) => {
    signal.throwIfAborted()
    assert.equal(e.text, phrase)
    assert.ok(!localAction(e.text, []), 'Test requires a model-planned action')
    if (live) {
      const liveAV = av.finishLive(e, signal)
      return Promise.all([
        runTurn({ control, dialog: new Dialog(), goal: e.text, signal, trace, liveAV }),
        liveAV.result.then((value) => {
          fullEvidence = value
          summaryMs = ms()
        }),
      ])
    }
    const audiovisual = av.finish(e, signal)
    return runTurn({ control, dialog: new Dialog(), goal: e.text, signal, trace, audiovisual })
  })
  await Promise.all([playback(), turn])
  assert.ok(planCount > 0 && evidence)
  if (live) {
    assert.ok(fullEvidence?.summary?.trim() && fullEvidence.samples > 0)
    assert.ok(firstPlanMs < summaryMs, 'Planner waited for the full audiovisual summary')
  }
  if (changing) assert.ok((fullEvidence ?? evidence).frames >= 2 && expected)
  assert.deepEqual(
    hits.map((h) => h.title),
    [expected],
  )
  frames.stop()
  const end = await bridge.ask('recordStop')
  recording = false
  assert.ok(
    end.displays.some((d) => d.bytes > 0),
    'Recording did not finalize',
  )
  log({
    pass: true,
    phrase,
    onsetMs: onsetAt,
    finalMs: finalAt,
    videoFramesRead: frameCount,
    planCount,
    firstPlan: evidence,
    firstPlanMs,
    summaryMs,
    finalFrames: fullEvidence?.frames,
    hit: hits[0].title,
    hitMs: hits[0].ms,
    afterAudioMs: Math.round(hits[0].ms - pcm.length / 32),
  })
}

try {
  await Promise.race([run(), stopped])
} finally {
  cancel.abort()
  try {
    frames?.stop()
    risk.close()
    brain.close()
    asr?.kill()
    if (recording) await bridge.ask('recordStop').catch(() => {})
    await av?.close()
  } finally {
    fixture?.kill()
    bridge?.close()
    await rm(directory, { recursive: true, force: true })
    process.off('SIGINT', abort)
    process.off('SIGTERM', abort)
  }
}
