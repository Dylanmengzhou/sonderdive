import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readKey } from '../terra.js'
import { Brain } from './brain.js'
import { Bridge, speech } from './bridge.js'
import { Control, stopWords } from './control.js'
import { Dialog } from './dialog.js'
import { createAudit } from './audit.js'
import { Archive, archiveRoot, ensureSpace } from './archive.js'
import { runTurn } from './turn.js'
import { ReviewGate } from './review.js'
import { SpeechStream } from './stream.js'

process.umask(0o077)
const secret = await readKey()
const brain = new Brain(secret)
const navigator = new Brain(secret)
const bridge = new Bridge()
const dialog = new Dialog()
const audit = createAudit({ secret })
let request = 0,
  generation = 0,
  active,
  idle,
  asr,
  archive,
  spaceTimer
let listening = false,
  stopping,
  exiting = false,
  recording = false
let latest,
  speechRequest,
  ignoredSpeech = false
function trace(event, id = request) {
  const entry = { ...event, at: Date.now() }
  audit(id, entry)
  try {
    archive?.event(id, entry)
  } catch {
    if (listening) queueMicrotask(() => pause('本地日志写入失败，录制已暂停'))
  }
}
const show = (text, reviewId) =>
  bridge.send({ op: 'status', text, reviewId, listening, recording, turns: dialog.turns })
const reviews = new ReviewGate({ dialog, trace, show })
function cancel(reason) {
  if (active) {
    trace({ event: 'interrupted', reason })
    active.abort()
    dialog.finish('interrupted', reason)
    bridge.send({ op: 'forget' })
  }
  active = undefined
}
function refresh() {
  clearTimeout(idle)
  idle = setTimeout(() => pause('空闲 90 秒，语音已暂停 · 已保留会话'), 90000)
}
function captureAudio(chunk) {
  try {
    archive?.audio(chunk)
  } catch (error) {
    pause('录音中断 · ' + error.message)
  }
}
async function pause(message = '已暂停 · 继续语音可接着说') {
  if (stopping) return stopping
  if (!listening && !archive) {
    show(message)
    return
  }
  ++generation
  listening = false
  stream.cancel('pause')
  cancel('pause')
  reviews.empty()
  clearTimeout(idle)
  clearInterval(spaceTimer)
  if (asr) {
    bridge.audio.unpipe(asr.stdin)
    asr.kill()
    asr = undefined
  }
  brain.close()
  navigator.close()
  show('正在保存本机回放…')
  stopping = (async () => {
    trace({ event: 'pause', reason: message })
    const mute = bridge.ask('mute').catch(() => {})
    const flush = archive
      ? bridge
          .ask('recordStop')
          .then((stats) => trace({ event: 'recording_end', ...stats }))
          .catch((error) => {
            trace({ event: 'failure', reason: error.message })
            message = '录屏保存异常 · ' + error.message
          })
      : Promise.resolve()
    await Promise.all([mute, flush])
    bridge.audio.off('data', captureAudio)
    bridge.audio.resume()
    recording = false
    if (archive) {
      trace({ event: 'mic_stop', bytes: archive.bytes, durationMs: archive.bytes / 32 })
      try {
        latest = await archive.finish()
      } catch (error) {
        message = '无法生成回放 · ' + error.message
      }
      archive = undefined
    }
    show(message)
  })()
  try {
    await stopping
  } finally {
    stopping = undefined
  }
}
const review = (msg, signal) => reviews.request(msg, signal)
const { apps } = await bridge.ask('catalog')
const stream = new SpeechStream({
  planner: navigator,
  bridge,
  apps,
  trace,
  show,
  beforeDispatch: () => cancel('early_navigation'),
})
const control = new Control({ bridge, brain, apps, show, review, log: trace })
async function command(goal) {
  refresh()
  if (ignoredSpeech) {
    trace({ event: 'utterance', text: goal, role: 'ignored', reason: 'manual' }, speechRequest)
    reviews.empty()
    return
  }
  if (reviews.final(goal)) {
    stream.cancel('review')
    return
  }
  cancel('speech')
  const id = ++request
  if (stopWords.has(goal.toLowerCase().trim())) {
    trace({ event: 'utterance', text: goal, contextTurns: dialog.turns })
    return pause()
  }
  const controller = (active = new AbortController())
  const signal = controller.signal
  try {
    const early = stream.finish(goal)
    const result = runTurn({ control, dialog, goal, signal, early, trace: (e) => trace(e, id) })
    show('听到 · ' + goal)
    const text = await result
    if (!signal.aborted) show(text)
  } catch (error) {
    if (!signal.aborted) show('暂停 · ' + error.message)
  } finally {
    if (active === controller) {
      active = undefined
      bridge.send({ op: 'forget' })
    }
  }
}
async function start() {
  if (stopping || exiting) return
  if (listening) return pause()
  listening = true
  const id = ++generation
  show('正在检查录音、录屏和控制权限…')
  const p = await bridge.ask('permissions')
  if (id !== generation) return
  if (!p.ax || !p.screen) {
    await pause('请授予辅助功能和屏幕录制权限后重启')
    await bridge.ask('request')
    return
  }
  archive = new Archive({ secret })
  trace({ event: 'starting', contextTurns: dialog.turns })
  recording = true
  show('正在启动本机录屏与语音…')
  const started = await bridge.ask('recordStart', { directory: archive.directory })
  if (id !== generation) return
  trace({ event: 'recording', ...started })
  spaceTimer = setInterval(() => {
    try {
      ensureSpace(archive.directory)
    } catch (e) {
      pause(e.message)
    }
  }, 5000)
  brain.warm()
  const recognizer = (asr = speech((e) => {
    if (id !== generation) return
    if (e.event === 'ready') {
      audioStarted
        .then(() => {
          if (id !== generation) return
          trace({ event: 'ready' })
          show('正在听 · 说出目标，按 Esc 暂停')
          refresh()
        })
        .catch((err) => {
          if (id === generation) pause(err.message)
        })
    } else if (e.event === 'onset') {
      reviews.onset()
      ignoredSpeech = false
      speechRequest = reviews.spokenId ? request : request + 1
      if (!reviews.current && !dialog.question) stream.begin(speechRequest)
      refresh()
      brain.warm()
      trace({ event: 'onset', reviewId: reviews.spokenId }, speechRequest)
      if (!reviews.current) show('正在听…')
    } else if (e.event === 'partial') {
      trace({ ...e, reviewId: reviews.spokenId }, speechRequest)
      if (!reviews.current && !ignoredSpeech) {
        stream.partial(e)
        show(stream.caption(e.text))
      }
    } else if (e.event === 'final' && e.text?.trim()) {
      command(e.text.trim())
    } else if (e.event === 'empty' || e.event === 'final') {
      stream.cancel('empty')
      reviews.empty()
      trace({ event: 'empty_audio' })
      if (!reviews.current)
        show(active ? '继续执行…' : dialog.question ? '请回答 · ' + dialog.lines.at(-1).text : '正在听…')
    }
  }))
  bridge.audio.on('data', captureAudio)
  bridge.audio.pipe(recognizer.stdin)
  const audioStarted = bridge.ask('listen')
  audioStarted.catch((e) => {
    if (id === generation) pause(e.message)
  })
  function lost() {
    if (id === generation) pause('语音识别中断，请重新启动')
  }
  recognizer.once('error', lost)
  recognizer.once('exit', lost)
}
async function exit() {
  if (exiting) return
  exiting = true
  await pause()
  dialog.clear()
  trace({ event: 'quit' })
  bridge.close()
}
function replay() {
  if (listening || stopping) return
  if (!latest && existsSync(archiveRoot))
    latest = readdirSync(archiveRoot)
      .sort()
      .reverse()
      .map((folder) => join(archiveRoot, folder, 'replay.html'))
      .find((file) => existsSync(file))
  if (!latest) return show('还没有回放 · 暂停语音后自动生成')
  spawn('/usr/bin/open', [latest], { stdio: 'ignore' })
}
bridge.on('event', ({ event, message, reviewId }) => {
  if (event === 'quit') exit()
  else if (event === 'stop' && listening) pause()
  else if (event === 'micError' || event === 'recordError') pause(message)
  else if (event === 'toggle') start().catch((e) => pause(e.message))
  else if (event === 'approve') reviews.button(reviewId)
  else if (event === 'replay') replay()
  else if (event === 'reset') {
    stream.cancel('reset')
    cancel('reset')
    dialog.clear()
    trace({ event: 'reset' })
    if (listening) pause('记忆已清空 · 录制已保存，点击开始语音')
    else show('记忆已清空 · 之前的本机回放仍保留')
  } else if (event === 'takeover' && listening && (active || dialog.turns || stream.current)) {
    if (dialog.hold) ignoredSpeech = true
    const changed = Boolean(active || stream.current) || dialog.lines.at(-1)?.boundary !== 'manual'
    stream.cancel('manual')
    cancel('manual')
    dialog.boundary('manual')
    if (changed) {
      trace({ event: 'manual' })
      show('已接管 · 保留上下文，可以接着说')
    }
  }
})
bridge.on('closed', async () => {
  if (!exiting) {
    stream.cancel('closed')
    cancel('closed')
    asr?.kill()
    brain.close()
    navigator.close()
    try {
      await archive?.finish()
    } finally {
      process.exit(1)
    }
  }
})
process.on('SIGINT', exit)
process.on('SIGTERM', exit)
process.on('SIGHUP', exit)
trace({ event: 'launch' })
show('开启后在本机保存录屏、原声、转写和操作日志')
console.log('Terra Voice ready · ⌃⌥Space / Esc')
