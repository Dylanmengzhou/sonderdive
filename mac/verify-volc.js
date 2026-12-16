// node mac/verify-volc.js [--session=/path/to/recording] [--transcripts]
// No microphone, desktop bridge or planner. Only selected PCM and prior ASR
// context go to the production Volcengine recognizer. No recorded text is used.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { readPCM } from '../minicpm/media.js'
import { speech } from './bridge.js'
import { volcSpeech, readVolcKey } from './volc-speech.js'

const log = (value) => console.log(JSON.stringify(value))
const ms = (value) => (Number.isFinite(value) ? Math.round(value) : null)
const stop = new AbortController()
let interrupted = false
const interrupt = () => {
  interrupted = true
  stop.abort()
}
const failed = Promise.withResolvers()
failed.promise.catch(() => {})
stop.signal.addEventListener('abort', () => failed.reject(Error('interrupted')), { once: true })
process.once('SIGINT', interrupt)
process.once('SIGTERM', interrupt)

async function bounded(promise, timeout) {
  const timer = setTimeout(interrupt, timeout)
  try {
    return await Promise.race([promise, failed.promise])
  } finally {
    clearTimeout(timer)
  }
}

function synthetic() {
  const directory = mkdtempSync(join(tmpdir(), 'terra-speech-'))
  try {
    const path = join(directory, 'question.wav')
    execFileSync(
      '/usr/bin/say',
      ['-v', 'Tingting', '--file-format=WAVE', '--data-format=LEI16@16000', '-o', path],
      { input: '请把当前窗口里的表格按日期从早到晚排好。', timeout: 15000 },
    )
    return [{ pcm: readPCM(path), review: false }]
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

// Archive time is wall time. Freeze only metadata available BEFORE each onset.
// Do not collect old transcripts, message bodies, model answers or frame paths.
function timeline(directory) {
  let origin,
    app,
    promptUntil = 0,
    current,
    startSample
  const rows = []
  for (const raw of readFileSync(join(directory, 'events.jsonl'), 'utf8').split('\n')) {
    if (!raw.trim()) continue
    const { event, at, app: foreground, timeoutMs, role, reviewId, startSample: sample } = JSON.parse(raw)
    if (event === 'mic_start') origin = at
    if (event === 'av_begin') startSample = sample
    if (event === 'onset' && Number.isFinite(origin)) {
      current = {
        offsetMs: at - origin,
        app,
        review: reviewId != null || at < promptUntil,
        startSample: sample ?? startSample,
      }
      startSample = undefined
      rows.push(current)
    }
    if (event === 'utterance' && current && role === 'ignored') current.spoken = false
    if ((event === 'utterance' || event === 'speech_final') && current && role !== 'ignored') {
      current.spoken = true
      current.omitHistory = role === 'review'
    }
    if (event === 'empty_audio') current = undefined
    if (event === 'confirm_prompt') promptUntil = at + (timeoutMs ?? 20000)
    if (['approved', 'review_cancelled', 'review_expired', 'reset'].includes(event)) promptUntil = 0
    if (event === 'manual' || event === 'reset') app = undefined
    if (
      typeof foreground === 'string' &&
      foreground.length <= 128 &&
      [
        'av_input',
        'model_input',
        'live_plan',
        'decision',
        'executed',
        'native_return',
        'local',
        'early_executed',
        'live_executed',
      ].includes(event)
    )
      app = foreground
  }
  return rows.filter((row) => row.spoken)
}

async function session(directory) {
  const rows = timeline(directory)
  const pcm = readPCM(join(directory, 'mic.wav'))
  // Re-segment locally before any upload. A local VAD span alone is insufficient:
  // the archived session must also have accepted a user utterance at this onset.
  const spans = []
  const done = Promise.withResolvers()
  let onset
  const local = speech((e) => {
    if (e.event === 'onset') onset = e.endSample
    if (e.event !== 'final' || !e.text?.trim()) return
    const { startSample, endSample } = e
    if (startSample >= 0 && startSample < onset && onset <= endSample && endSample * 2 <= pcm.length)
      spans.push({ startSample, endSample, offsetMs: onset / 16 })
  })
  local.once('error', done.reject)
  local.once('close', (code) => (code === 0 ? done.resolve() : done.reject(Error('local scan'))))
  try {
    local.stdin.end(pcm)
    await bounded(done.promise, 30000 + pcm.length / 32)
  } finally {
    local.kill()
  }
  const clips = []
  let index = 0
  for (const span of spans) {
    // New archives have exact sample positions. Use the onset clock only
    // for older archives without them, never reuse one record for two turns.
    const i = rows.findIndex(
      (row, n) =>
        n >= index &&
        (Number.isSafeInteger(row.startSample)
          ? span.startSample === row.startSample
          : Math.abs(span.offsetMs - row.offsetMs) < 600),
    )
    if (i < 0) continue
    index = i + 1
    const { app, review, omitHistory } = rows[i]
    clips.push({
      ...span,
      app,
      review,
      omitHistory,
      pcm: pcm.subarray(span.startSample * 2, span.endSample * 2),
    })
  }
  log({ recordedTurns: rows.length, matchedSegments: clips.length, localSegments: spans.length })
  if (!clips.length) throw Error('no matching speech')
  return clips
}

// Replace non-selected audio with silence. Preserve ordinary pauses and let
// the production recognizer handle new speech during a pending cloud final.
function schedule(clips) {
  let sample = 0
  return clips.map((clip, index) => {
    const next = clips[index + 1]
    const gap = next ? Math.max(0, Math.min(32000, next.startSample - clip.endSample)) : 16000
    const base = sample
    const end = base + clip.pcm.length / 2
    sample = end + gap
    return { ...clip, index, base, end, gap, local: {}, cloud: {} }
  })
}

async function verify(clips, key, transcripts, archived) {
  const turns = schedule(clips)
  const lines = []
  const current = {}
  let start,
    cloud,
    passed = 0
  const localReady = Promise.withResolvers()
  const cloudReady = Promise.withResolvers()
  const complete = Promise.withResolvers()
  const safe = (text) => text?.replaceAll(key, '[redacted]') ?? null

  function report(turn) {
    const { local, cloud: remote, review, app, index } = turn
    const actual = remote.volc && Number.isFinite(turn.lastPacket)
    if (actual) passed++
    const duration = (turn.end - turn.base) / 16
    log({
      turn: index + 1,
      reference: archived ? 'local_vad_end' : 'wav_end',
      durationMs: ms(duration),
      provider: actual ? 'volcengine' : 'fallback_or_empty',
      review,
      hasApp: !!app,
      historyTurns: turn.historyTurns,
      contexts: turn.contexts,
      hotwords: turn.hotwords,
      localChars: local.text?.length ?? 0,
      cloudChars: actual ? remote.text.length : 0,
      sameText: actual ? local.text === remote.text : null,
      localFirstMs: ms(local.first),
      cloudFirstMs: ms(remote.first),
      cloudFirstLeadMs: ms(local.first - remote.first),
      cloudFirstBeforeEndMs: ms(duration - remote.first),
      localFinalLagMs: ms(local.end - duration),
      finalLagMs: ms(remote.end - duration),
      cloudPacketFromOnsetMs: ms(turn.firstPacket),
      cloudFinalFromOnsetMs: ms(turn.lastPacket),
      cloudAfterEndpointMs: ms(turn.afterEndpoint),
      fallbackReason: turn.reason,
      ...(transcripts ? { local: safe(local.text), cloud: actual ? safe(remote.text) : null } : {}),
    })
    turn.reported = true
    if (turns.every((t) => t.reported)) complete.resolve()
  }

  const observe = (side, ready) => (e) => {
    if (e.event === 'ready') return ready.resolve()
    if (e.event === 'onset') {
      // Bind by sample clock, never by the turn being fed to stdin. The
      // recognizer can lag playback and finish the prior turn on this event.
      const turn = turns.find((t) => e.endSample > t.base && e.endSample <= t.end + t.gap)
      if (!turn || turn[side].started) return failed.reject(Error('unexpected onset'))
      turn[side].started = true
      current[side] = turn
      if (side === 'cloud') turn.historyTurns = lines.length
      return
    }
    const active = current[side]
    if (!active) return
    const row = active[side]
    const elapsed = performance.now() - start - active.base / 16
    if (
      e.event === 'partial' &&
      !e.speculative &&
      !e.flushing &&
      e.text?.trim() &&
      (side === 'local' || e.provider === 'volcengine')
    )
      row.first ??= elapsed
    if (e.event === 'final' || e.event === 'empty') {
      row.end = elapsed
      row.text = e.text?.trim() ?? ''
      row.volc = e.event === 'final' && e.provider === 'volcengine' && !!row.text
      if (side === 'cloud' && !active.review && !active.omitHistory && row.text) {
        lines.push({
          role: 'user',
          text: row.text,
          activity: active.app ? [{ kind: 'foreground', app: active.app }] : [],
        })
      }
      current[side] = undefined
      if (active.local.end !== undefined && active.cloud.end !== undefined) report(active)
    }
  }
  const baseline = speech(observe('local', localReady))
  try {
    cloud = volcSpeech(observe('cloud', cloudReady), {
      key,
      context: () => ({
        lines: lines.slice(),
        app: current.cloud?.app,
        review: current.cloud?.review ?? false,
      }),
      trace: ({ event, ms, afterEndpointMs, contexts, hotwords, reason }) => {
        const active = current.cloud
        if (!active) return
        if (event === 'asr_fallback') {
          const allowed = [
            'handshake',
            'audio_stream',
            'transport',
            'closed',
            'context',
            'cooldown',
            'no_key',
            'final_timeout',
            'utterance_limit',
            'empty_result',
            'early_final',
            'clock',
            'congestion',
            'invalid_response',
            'next_utterance',
          ]
          active.reason = allowed.includes(reason) ? reason : 'service_error'
        }
        if (event === 'asr_context') Object.assign(active, { contexts, hotwords })
        if (event === 'asr_cloud_partial') active.firstPacket ??= ms
        if (event === 'asr_cloud_final') {
          active.lastPacket = ms
          active.afterEndpoint = afterEndpointMs
        }
      },
    })
    for (const child of [baseline, cloud]) {
      child.once('error', failed.reject)
      child.once('close', () => failed.reject(Error('recognizer stopped')))
    }
    await bounded(Promise.all([localReady.promise, cloudReady.promise]), 20000)
    start = performance.now()
    const replay = async () => {
      for (const { pcm, base, gap } of turns) {
        const length = pcm.length + gap * 2
        for (let offset = 0; offset < length; offset += 640) {
          const block = Buffer.alloc(Math.min(640, length - offset))
          if (offset < pcm.length) pcm.copy(block, 0, offset, offset + block.length)
          const due = start + base / 16 + (offset + block.length) / 32
          await sleep(Math.max(0, due - performance.now()), undefined, { signal: stop.signal })
          baseline.stdin.write(block)
          cloud.stdin.write(block)
        }
      }
    }
    const last = turns.at(-1)
    await bounded(replay(), (last.end + last.gap) / 16 + 10000)
    await Promise.race([complete.promise, failed.promise, sleep(3500, undefined, { signal: stop.signal })])
    for (const turn of turns) if (!turn.reported) report(turn)
    log({ turns: turns.length, volcFinals: passed, pass: turns.length === passed })
    if (passed !== turns.length) process.exitCode = 1
  } finally {
    stop.abort()
    baseline.kill()
    cloud?.kill()
  }
}

let stage = 'options'
try {
  const { values } = parseArgs({
    options: { session: { type: 'string' }, transcripts: { type: 'boolean' } },
  })
  if (values.session !== undefined && !values.session.trim()) throw Error('missing session path')
  stage = values.session ? 'local_session' : 'synthesis'
  const clips = values.session ? await session(values.session) : synthetic()
  stage = 'credential'
  const key = await readVolcKey()
  stage = 'recognition'
  await verify(clips, key, values.transcripts, Boolean(values.session))
} catch {
  // Never log raw errors, payloads, access-bearing URLs or recording paths.
  log({ pass: false, stage, stopped: interrupted })
  process.exitCode = 1
} finally {
  process.off('SIGINT', interrupt)
  process.off('SIGTERM', interrupt)
}
