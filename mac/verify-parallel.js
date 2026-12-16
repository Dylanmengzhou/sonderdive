// Synthetic speech -> local streaming ASR -> Terra -> one native focus change.
// The recording required by VideoFeed stays in a private temporary directory.
// The model sees only the offline fixture's isolated window stream.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { readKey } from '../terra.js'
import { AVInput } from './av.js'
import { Brain } from './brain.js'
import { Bridge, root, speech } from './bridge.js'
import { readVolcKey, volcSpeech } from './volc-speech.js'
import { FrameRing } from './frames.js'
import { navigation } from './navigation.js'
import { LivePlanner } from './parallel.js'
import { fixtureSource } from './voice-fixture.js'

process.umask(0o077)
const volcKey = process.argv.includes('--volc') ? await readVolcKey() : null
const withAV = process.argv.includes('--av')
const phrase = '在当前窗口里把焦点移到用于查找内容的那个输入框，先放在那里就行，不用输入任何文字'
const brain = new Brain(await readKey())
const directory = await mkdtemp(join(tmpdir(), 'terra-parallel-'))
const cancel = new AbortController()
const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(withAV ? 120000 : 60000)])
const abort = (error) => cancel.abort(error instanceof Error ? error : Error('Test interrupted'))
const stopped = new Promise((_, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), { once: true })
})
process.on('SIGINT', abort)
process.on('SIGTERM', abort)
let native,
  fixture,
  asr,
  av,
  frames,
  live,
  token,
  recording = false
let started, duration, onset, firstPartial, finalAt, firstPlan, proposed, dispatched, verified
let pairedAt,
  inputAt,
  encodedAt,
  positions = 0
let reads = 0,
  plans = 0
const times = []
const partials = new Set()
const images = new Map()
const elapsed = () => performance.now() - started
const log = (data) => console.log(JSON.stringify(data))
const available = () => !signal.aborted && reads > 0 && (!withAV || av?.paired === true)

// Keep only counters and timings. No frame, audio, transcript or local
// interpretation is logged or passed from MiniCPM to the remote planner.
function traceAV({ event, visual }) {
  if (event === 'av_paired') pairedAt ??= elapsed()
  if (event === 'av_input' && visual) inputAt ??= elapsed()
  if (event === 'av_encoded' && visual) encodedAt ??= elapsed()
}

async function finishAV(endpoint) {
  const expected = endpoint.endSample - endpoint.startSample
  const { ready, result } = av.finishLive(endpoint, signal)
  const submitted = await ready
  const readyMs = Math.round(elapsed())
  assert.ok(submitted.frames > 0 && submitted.samples > 0 && submitted.samples <= expected)
  const evidence = await result
  assert.ok(evidence.frames >= submitted.frames)
  assert.equal(evidence.samples, expected)
  assert.ok(typeof evidence.summary === 'string' && evidence.summary.trim().length > 0)
  return {
    pairedMs: Math.round(pairedAt),
    inputMs: Math.round(inputAt),
    encodedMs: Math.round(encodedAt),
    readyMs,
    resultMs: Math.round(elapsed()),
    frames: evidence.frames,
    samples: evidence.samples,
    summaryPresent: true,
    positions,
  }
}

function trace({ event, op, modelMs, reason }) {
  if (!['live_plan', 'live_action', 'live_executed', 'live_skipped', 'live_failure'].includes(event)) return
  times.push({ event, op, modelMs, reason, atMs: Math.round(elapsed()) })
}
function scope(frame) {
  return (
    !!fixture?.pid &&
    fixture.exitCode === null &&
    fixture.signalCode === null &&
    frame?.pid === fixture.pid &&
    (!token || frame.token === token)
  )
}
function check(frame) {
  signal.throwIfAborted()
  if (!scope(frame)) {
    abort(Error('Fixture process or window changed'))
    signal.throwIfAborted()
  }
  return frame
}
const scene = async () => check(await native.ask('scene'))

// Never forward arbitrary options from the planner to the OS. Pin PID and
// window identity on the native side as well as before and after each call.
const bridge = {
  async ask(op, args = {}) {
    const current = await scene()
    if (op === 'scene' || op === 'front') return current
    const target = { pid: fixture.pid, token }
    if (op === 'videoFrame') {
      if (args.pid !== undefined) assert.equal(args.pid, fixture.pid)
      if (args.token !== undefined) assert.equal(args.token, token)
      const frame = check(await native.ask('videoFrame', target))
      await scene()
      assert.ok(frame.jpeg && frame.seq && frame.width && frame.height)
      images.set(frame.jpeg, { width: frame.width, height: frame.height })
      reads++
      return frame
    }
    if (
      op !== 'focusSearch' ||
      args.pid !== fixture.pid ||
      args.token !== token ||
      !available() ||
      proposed === undefined ||
      dispatched !== undefined ||
      finalAt !== undefined ||
      elapsed() >= duration
    ) {
      abort(Error('Unexpected, duplicate or late fixture action blocked'))
      signal.throwIfAborted()
    }
    dispatched = elapsed()
    const receipt = await native.ask('focusSearch', target)
    assert.equal(receipt.focused, true, 'Native focus change was not verified: ' + receipt.reason)
    assert.equal(receipt.alreadyFocused, false, 'Search field was already focused')
    await scene()
    verified = elapsed()
    return receipt
  },
}

const planner = {
  warm: () => brain.warm(),
  async plan({ goal, image, width, height, partial, batch, onAction, signal: turnSignal }) {
    await scene()
    const original = images.get(image)
    assert.ok(original && original.width === width && original.height === height, 'Unverified frame')
    assert.ok(partial && batch && partials.has(goal), 'Unverified synthetic utterance')
    assert.equal(finalAt, undefined)
    firstPlan ??= elapsed()
    plans++
    return brain.plan({
      goal,
      image,
      width,
      height,
      partial,
      batch,
      signal: AbortSignal.any([signal, turnSignal].filter(Boolean)),
      onAction(action, index) {
        if (action.op === 'focusSearch' && !action.review) proposed ??= elapsed()
        onAction?.(action, index)
      },
    })
  },
}

async function run() {
  const wav = join(directory, 'question.wav')
  execFileSync(
    '/usr/bin/say',
    ['-v', 'Tingting', '--file-format=WAVE', '--data-format=LEI16@16000', '-o', wav],
    { input: phrase, timeout: 15000 },
  )
  const source = fixtureSource(wav)
  duration = source.pcm.length / 32 // Real WAV duration, excluding ASR tail padding.
  native = new Bridge(true)
  native.once('closed', () => abort(Error('Native bridge exited')))
  native.on('event', ({ event }) => {
    if (event === 'recordError' || (started && event === 'takeover')) abort(Error('Capture interrupted'))
  })
  fixture = spawn('mac/bin/chat-test', [], { cwd: root })
  fixture.once('error', abort)
  fixture.once('exit', () => abort(Error('Offline fixture exited')))
  const visible = Promise.withResolvers()
  const selected = Promise.withResolvers()
  createInterface({ input: fixture.stdout }).on('line', (line) => {
    if (line === 'ready') visible.resolve()
    else if (line === 'selected:陈雨') selected.resolve()
    else if (line.startsWith('draft:') || line.startsWith('sent:'))
      abort(Error('Unexpected message activity'))
  })
  await visible.promise
  for (let i = 0; i < 60; i++) {
    if (scope(await native.ask('scene').catch(() => null))) break
    await sleep(50, undefined, { signal })
  }
  // The fixture initially focuses its search field. Move to an empty editor
  // first so a no-op cannot pass the test. This setup command is never exposed.
  await sleep(350, undefined, { signal })
  token = (await scene()).token
  assert.ok(token)
  assert.equal((await native.ask('label', { pid: fixture.pid, token, text: '陈雨' })).pressed, true)
  await selected.promise
  await scene()
  const ready = Promise.withResolvers()
  const done = Promise.withResolvers()
  if (withAV) {
    // As in production, the native stream fans out to two independent readers.
    av = new AVInput({
      bridge,
      trace: traceAV,
      scope,
    })
  }
  const recognize = volcKey ? (callback) => volcSpeech(callback, { key: volcKey }) : speech
  asr = recognize((e) => {
    if (signal.aborted) return
    try {
      if (e.event === 'ready') return ready.resolve()
      if (e.event === 'onset') {
        assert.ok(started && onset === undefined, 'Speech split or unexpected onset')
        onset = elapsed()
        av?.begin(1, e)
        live.begin(1)
      } else if (e.event === 'position' && av) {
        assert.ok(onset !== undefined && finalAt === undefined)
        positions++
        av.advance(e)
      } else if (e.event === 'partial') {
        assert.ok(onset !== undefined && finalAt === undefined)
        assert.ok(!navigation(e.text, []), 'Local shortcut would invalidate this test')
        if (!e.flushing && !e.speculative) firstPartial ??= elapsed()
        partials.add(e.text)
        Promise.resolve(live.partial(e)).catch(abort)
      } else if (e.event === 'final') {
        assert.ok(onset !== undefined && finalAt === undefined)
        if (volcKey) assert.equal(e.provider, 'volcengine')
        finalAt = elapsed()
        assert.equal(e.text, phrase.replaceAll('，', ''), 'Unexpected ASR transcript')
        done.resolve(Promise.all([live.finish(e.text), av && finishAV(e)]))
      } else if (e.event === 'empty') abort(Error('Empty ASR result'))
    } catch (error) {
      abort(error)
    }
  })
  asr.once('error', abort)
  asr.once('exit', () => abort(Error('ASR stopped')))
  await Promise.all([brain.warm(), ready.promise, av?.warm()])
  await scene()
  recording = true
  const start = await native.ask('recordStart', { directory })
  assert.ok(start.displays.length)
  await scene()
  frames = new FrameRing({ bridge, trace, scope })
  live = new LivePlanner({
    bridge,
    frames,
    planner,
    apps: [],
    trace,
    scope,
    show: () => {},
    available,
    beforeDispatch: (action) => action.op === 'focusSearch' && available(),
  })
  Promise.resolve(frames.start()).catch(abort)
  for (let i = 0; i < 120 && !reads; i++) await sleep(50, undefined, { signal })
  assert.ok(reads > 0, 'No verified fixture frame')
  await scene()
  started = performance.now()
  const [[receipts, evidence]] = await Promise.all([
    done.promise,
    source.play((chunk) => {
      av?.audio(chunk)
      asr.stdin.write(chunk)
    }, signal),
  ])
  await scene()
  log({
    provider: volcKey ? 'volcengine' : 'local',
    onsetMs: Math.round(onset),
    firstPartialMs: Math.round(firstPartial),
    firstPlanMs: Math.round(firstPlan),
    proposalMs: Math.round(proposed),
    dispatchMs: Math.round(dispatched),
    verifiedMs: Math.round(verified),
    wavEndMs: Math.round(duration),
    beforeWavEndMs: Math.round(duration - verified),
    finalMs: Math.round(finalAt),
    frameReads: reads,
    av: evidence,
    plans,
    events: times,
  })
  assert.ok(plans > 0 && reads > 1 && firstPlan >= firstPartial && firstPartial >= onset)
  assert.ok(proposed >= firstPlan && dispatched >= proposed && verified >= dispatched)
  assert.ok(verified < duration && verified < finalAt, 'Focus did not change before speech ended')
  if (withAV) {
    assert.ok(positions > 0, 'No live ASR audio positions')
    assert.ok(pairedAt >= onset && pairedAt <= firstPlan, 'Terra planned before AV pairing')
    assert.ok(inputAt >= pairedAt && inputAt < dispatched, 'Focus changed before MiniCPM input')
    assert.ok(encodedAt >= inputAt && encodedAt < duration, 'No AV encoding during speech')
  }
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].op, 'focusSearch')
  assert.equal(receipts[0].pid, fixture.pid)
  assert.ok(times.some((e) => e.event === 'live_executed' && e.op === 'focusSearch'))
}

try {
  await Promise.race([run(), stopped])
} finally {
  cancel.abort()
  try {
    live?.cancel('test_end')
    frames?.stop()
    av?.close()
    brain.close()
    asr?.kill()
    if (recording) await native.ask('recordStop').catch(() => {})
  } finally {
    fixture?.kill()
    native?.close()
    await rm(directory, { recursive: true, force: true })
    process.off('SIGINT', abort)
    process.off('SIGTERM', abort)
  }
}
log({ pass: true, operation: 'focusSearch' })
