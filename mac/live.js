import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readKey } from '../terra.js'
import { Brain } from './brain.js'
import { Bridge } from './bridge.js'
import { readVolcKey, volcSpeech } from './volc-speech.js'
import { Dialog } from './dialog.js'
import { createAudit } from './audit.js'
import { Archive, archiveRoot, ensureSpace } from './archive.js'
import { AVInput } from './av.js'
import { desktopModel } from './computer-plan.js'
import { ComputerLoop } from './computer.js'

process.umask(0o077)
const secret = await readKey()
const volcKey = await readVolcKey().catch(() => null)
const brain = new Brain(secret)
const bridge = new Bridge()
const dialog = new Dialog()
const audit = createAudit({ secret })
let request = 0,
  generation = 0,
  listening = false,
  recording = false,
  exiting = false
let asr,
  archive,
  latest,
  stopping,
  spaceTimer,
  release,
  ignored = false
const notice = volcKey
  ? '火山识别 · 语音、上下文和屏幕帧上云 · 本机录音录屏'
  : '本机识别 · 指令和屏幕帧上云 · 本机录音录屏'
const show = (text, phase = 'notice', caption = '') =>
  bridge.send({ op: 'status', text, phase, caption, notice, listening, recording, turns: dialog.turns })

function trace(event, id = request) {
  const entry = { ...event, at: Date.now() }
  audit(id, entry)
  try {
    archive?.event(id, entry)
  } catch {
    if (listening) queueMicrotask(() => pause('本机日志写入失败，已暂停'))
  }
}

const av = new AVInput({ bridge, trace, desktop: true })
const computer = new ComputerLoop({
  bridge,
  brain,
  dialog,
  trace,
  show: (text) => show(text, computer.current?.final ? 'working' : 'result', computer.current?.stable),
})
function captureAudio(chunk) {
  try {
    archive?.audio(chunk)
    if (listening) av.audio(chunk)
  } catch (error) {
    pause('录音中断 · ' + error.message)
  }
}

function listenTo(e) {
  if (e.event === 'onset') {
    ignored = false
    request++
    trace({ event: 'onset', startSample: e.startSample, endSample: e.endSample })
    computer.begin(request)
    av.begin(request, e)
    show('正在听…', 'speaking')
  } else if (e.event === 'position') {
    if (!ignored) av.advance(e)
  } else if (e.event === 'partial') {
    trace(e)
    if (ignored) return
    if (e.text && !e.flushing) show((e.speculative ? '预听 · ' : '正在听 · ') + e.text, 'speaking', e.text)
    computer.partial(e)
  } else if (e.event === 'empty' || e.event === 'final') {
    if (ignored) {
      trace({ event: 'utterance', role: 'ignored', text: e.text, reason: 'manual' })
      return
    }
    if (!e.text?.trim()) {
      av.cancel('empty')
      computer.empty()
      trace({ event: 'empty_audio' })
      show(computer.current ? '继续执行…' : '正在听…', computer.current ? 'working' : 'listening')
      return
    }
    // The optional local summary runs alongside Terra. Never block input on it.
    const { result } = av.finishLive(e, new AbortController().signal)
    computer.final(e.text, {
      provider: e.provider,
      allowHistory: e.allowHistory,
      audiovisual: result,
      voiceEndLagMs: e.voiceEndLagMs,
      voiceEndSample: e.voiceEndSample,
    })
  }
}

async function start() {
  if (exiting || stopping) return
  if (listening) return pause()
  clearTimeout(release)
  listening = true
  const id = ++generation
  show('正在检查麦克风、录屏和辅助功能…', 'starting')
  const permissions = await bridge.ask('permissions')
  if (id !== generation) return
  if (!permissions.ax || !permissions.screen) {
    await pause('请在系统设置授权辅助功能和屏幕录制后重启')
    await bridge.ask('request')
    return
  }
  brain.warm()
  brain.fork().warm()
  av.warm().catch(() => {
    if (id === generation) trace({ event: 'av_deferred', reason: 'warm_failed' })
  })
  archive = new Archive({ secret })
  trace({ event: 'starting', mode: 'computer', contextTurns: dialog.turns })
  recording = true
  show('正在启动屏幕视频流和语音…', 'starting')
  const started = await bridge.ask('recordStart', { directory: archive.directory })
  if (id !== generation) return
  trace({ event: 'recording', ...started })
  spaceTimer = setInterval(() => {
    try {
      ensureSpace(archive.directory)
    } catch (error) {
      pause(error.message)
    }
  }, 5000)
  // Prime the active display even before the first speech segment. The
  // ScreenCaptureKit feed continues while Terra is planning or typing.
  const screen = bridge.ask('computerFrame', { preview: true }).then(
    (f) => Boolean(f.jpeg),
    () => false,
  )
  const recognizer = (asr = volcSpeech(
    (e) => {
      if (id !== generation) return
      if (e.event !== 'ready') return listenTo(e)
      Promise.all([screen, bridge.ask('listen')])
        .then(([videoReady]) => {
          if (id !== generation) return
          trace({ event: 'av_ready', videoReady })
          trace({ event: 'ready', provider: e.provider })
          if (!computer.current)
            show(
              videoReady
                ? '正在听 · ' + (volcKey ? '火山识别' : '本机识别') + ' · Sol 6.2 直接操作 · Esc 暂停'
                : '正在听 · 等待屏幕画面，Esc 暂停',
              videoReady ? 'listening' : 'notice',
            )
        })
        .catch((error) => {
          if (id === generation) pause(error.message)
        })
    },
    {
      key: volcKey,
      context: async () => {
        const front = await bridge.ask('front').catch(() => null)
        return { lines: dialog.speechLines, app: front?.app }
      },
      trace: (e) => {
        if (id !== generation) return
        trace(e)
        if (e.event === 'asr_fallback' && !ignored) show('本句使用本机识别')
      },
    },
  ))
  bridge.audio.on('data', captureAudio)
  bridge.audio.pipe(recognizer.stdin)
  const lost = () => {
    if (id === generation) pause('语音中断 · 点击开始语音重试')
  }
  recognizer.once('error', lost)
  recognizer.once('exit', lost)
}

function disconnect(reason) {
  ++generation
  listening = false
  clearTimeout(release)
  clearInterval(spaceTimer)
  computer.cancel(reason)
  av.close()
  if (asr) {
    bridge.audio.unpipe(asr.stdin)
    asr.kill()
    asr = undefined
  }
  brain.close()
}
const pausedText = '已暂停 · 保留会话，点击继续语音'
async function pause(message = pausedText) {
  if (stopping) return stopping
  if (!listening && !archive) {
    show(message, message === pausedText ? 'paused' : 'notice')
    return
  }
  disconnect('pause')
  show('正在保存本机回放…', 'saving')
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
    show(message, message === pausedText ? 'paused' : 'notice')
  })()
  try {
    await stopping
  } finally {
    stopping = undefined
  }
}
async function exit() {
  if (exiting) return
  exiting = true
  await pause()
  clearTimeout(release)
  av.close()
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

bridge.on('event', ({ event, message }) => {
  if (event === 'quit') exit()
  else if (event === 'stop' && listening) pause()
  else if (event === 'micError' || event === 'recordError') pause(message)
  else if (event === 'toggle') start().catch((error) => pause(error.message))
  else if (event === 'replay') replay()
  else if (event === 'reset') {
    computer.cancel('reset')
    dialog.clear()
    trace({ event: 'reset' })
    if (listening) pause('记忆已清空 · 录制已保存，点击开始语音')
    else show('记忆已清空 · 之前的本机回放仍保留')
  } else if (event === 'takeover' && listening && (computer.current || av.turn || dialog.turns)) {
    const changed = !!computer.current || dialog.lines.at(-1)?.boundary !== 'manual'
    ignored = true
    computer.cancel('manual')
    av.cancel('manual')
    asr?.cancelTurn()
    dialog.boundary('manual')
    if (changed) {
      trace({ event: 'manual' })
      show('已接管 · 保留上下文，可以接着说')
    }
  }
})
bridge.on('closed', async () => {
  if (!exiting) {
    disconnect('closed')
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
trace({ event: 'launch', mode: 'computer', model: desktopModel })
show('Terra · ' + notice, 'boot')
av.warm()
  .then(() => {
    if (!listening && !exiting && !stopping) {
      trace({ event: 'av_warm' })
      show('已就绪 · Sol 6.2 · ' + notice, 'ready')
      release = setTimeout(() => {
        if (!listening) av.close()
      }, 300000)
      release.unref()
    }
  })
  .catch(() => {
    if (!listening && !exiting && !stopping) show('本机摘要未就绪 · ' + notice)
  })
console.log('Terra Voice ready · ⌃⌥Space / Esc')
