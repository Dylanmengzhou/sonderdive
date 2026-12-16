import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readKey } from '../terra.js'
import { Brain } from './brain.js'
import { Bridge } from './bridge.js'
import { readVolcKey, volcSpeech } from './volc-speech.js'
import { permitted } from './navigation.js'
import { Control, stopWords, localAction } from './control.js'
import { Dialog } from './dialog.js'
import { createAudit } from './audit.js'
import { Archive, archiveRoot, ensureSpace } from './archive.js'
import { runTurn } from './turn.js'
import { ReviewGate } from './review.js'
import { SpeechStream } from './stream.js'
import { FrameRing } from './frames.js'
import { LivePlanner } from './parallel.js'
import { RiskPool } from './dispatch.js'
import { AVInput } from './av.js'
import { connectWindow } from '../kleki/host.js'
import { Studio, prepareSketch } from '../kleki/studio.js'
import { WorkspacePicker, webTools } from './workspace.js'
import { fixtureSource } from './voice-fixture.js'

process.umask(0o077)
const voiceFile = process.argv.find((a) => a.startsWith('--voice-file='))?.slice('--voice-file='.length)
let oneShot = voiceFile ? fixtureSource(voiceFile) : undefined
let playback
const secret = await readKey()
const volcKey = await readVolcKey().catch(() => null)
const speechNotice = volcKey ? '火山识别 · 语音和上下文上云，本机录音录屏' : '本机识别 · 开始后录音录屏'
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
let studio,
  drawing = false,
  opening = false
const show = (text, reviewId) =>
  bridge.send({ op: 'status', text, reviewId, listening, recording, drawing, opening, turns: dialog.turns })
const av = new AVInput({ bridge, trace, scope: (frame) => !drawing || frame.pid === studio?.surface.pid })
const frames = new FrameRing({ bridge, trace, scope: (frame) => !drawing && !playback && frame.pid > 0 })
const speechBrain = new Brain(secret)
const previewBrain = new Brain(secret)
const risk = new RiskPool(() => new Brain(secret))
const penBrain = new Brain(secret)
const workspaceBrain = new Brain(secret)
function windowClosed(closed) {
  if (studio?.surface !== closed || exiting) return
  studio.cancel('window_closed')
  studio = undefined
  if (drawing) {
    drawing = false
    penBrain.close()
    pause('画布已关闭，语音已暂停')
  }
}
async function prepareWorkspace(tool, id, signal) {
  const resume = tool === 'resume_canvas'
  const prior = studio
  if (resume && (!prior || prior.surface.closed)) throw Error('之前的画布已经关闭')
  if (!resume && tool !== 'web_canvas') throw Error('没有可用的网页工具')
  const site = webTools.web_canvas
  trace({ event: 'workspace_opening', tool, url: site.url }, id)
  show(resume ? '正在回到画布…' : '正在打开 ' + site.name + ' 空白画布…')
  penBrain.warm()
  const surface = resume ? prior.surface : await connectWindow(windowClosed)
  try {
    signal.throwIfAborted()
    await surface.front()
    await surface.check()
    const proof = await surface.verify()
    signal.throwIfAborted()
    if (resume) {
      if (studio !== prior || proof.count !== prior.brush.painted.length)
        throw Error('画布已改变，请重新选择')
      trace({ event: 'workspace_resume', pid: surface.pid, ...proof }, id)
      return prior
    }
    if (proof.count !== 0 || proof.ink !== 0) throw Error('网页画布不为空，已保留原稿')
    trace({ event: 'workspace_blank', pid: surface.pid, ...proof }, id)
    if (playback) {
      const recording = await surface.record()
      signal.throwIfAborted()
      playback.recordStart = recording.startedAt
      trace({ event: 'tab_recording', offsetMs: recording.startedAt - playback.start }, id)
    }
    signal.throwIfAborted()
    const draft = new Studio({ surface, brain: penBrain, trace, show, original: true })
    signal.addEventListener(
      'abort',
      () => {
        if (studio !== draft) surface.detach()
      },
      { once: true },
    )
    return draft
  } catch (e) {
    if (!resume) surface.detach()
    throw e
  }
}
const picker = new WorkspacePicker({
  planner: workspaceBrain,
  open: prepareWorkspace,
  trace,
  current: () =>
    studio && !studio.surface.closed
      ? { title: studio.doc.title, parts: [...new Set(studio.doc.strokes.map((s) => s.part))] }
      : null,
  available: () =>
    listening &&
    !reviews.current &&
    !live.state?.dispatched &&
    !stream.current?.attempts &&
    !stream.current?.pending &&
    !ignoredSpeech,
})
function adopt(draft) {
  if (studio && studio !== draft) {
    studio.cancel('new_document')
    studio.surface.detach()
  }
  studio = draft
}
async function toggleStudio() {
  if (opening || listening || stopping || exiting) return
  if (drawing) {
    drawing = false
    studio?.cancel('desktop')
    penBrain.close()
    show('桌面模式 · 可以直接说想画什么')
    return
  }
  opening = true
  show('正在打开独立 Kleki 画布…')
  try {
    if (!studio || studio.surface.closed) {
      const surface = await connectWindow(windowClosed)
      if (exiting) {
        surface.detach()
        return
      }
      adopt(new Studio({ surface, brain: penBrain, trace, show, available: () => av.paired }))
    }
    await studio.surface.front()
    drawing = true
    trace({ event: 'studio_ready', title: studio.doc.title, pid: studio.surface.pid })
    opening = false
    show('Kleki 已打开 · 点开始语音，可以边画边改')
  } catch (error) {
    opening = false
    show('画布未就绪 · ' + error.message)
  }
}
let preheatRelease
const reviews = new ReviewGate({ dialog, trace, show })
function cancel(reason, keepAnchor = false) {
  if (active) {
    trace({ event: 'interrupted', reason })
    active.abort()
    if (!drawing) dialog.finish('interrupted', reason)
    if (!keepAnchor) bridge.send({ op: 'forget' })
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
    if (listening) av.audio(chunk)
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
  studio?.cancel('pause')
  penBrain.close()
  picker.cancel()
  workspaceBrain.close()
  playback?.controller.abort()
  playback = undefined
  live.cancel('pause')
  frames.stop()
  risk.close()
  speechBrain.close()
  previewBrain.close()
  stream.cancel('pause')
  av.close()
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
  beforeDispatch: () => {
    if (playback || live.state?.dispatched || picker.state?.prepared || !av.paired) return false
    cancel('early_navigation')
  },
})
const live = new LivePlanner({
  bridge,
  frames,
  planner: speechBrain,
  desktop: new Control({ bridge, brain: previewBrain, apps, frames, risk, log: trace, show: () => {} }),
  apps,
  trace,
  show,
  context: () => dialog.lines.slice(),
  available: () =>
    listening &&
    !drawing &&
    !playback &&
    !ignoredSpeech &&
    !reviews.current &&
    !dialog.question &&
    !picker.state?.prepared &&
    !stream.current?.pending &&
    !stream.current?.candidate &&
    !stream.current?.attempts &&
    av.paired,
  beforeDispatch: () => {
    cancel('live_navigation', true)
    return true
  },
})
const control = new Control({ bridge, brain, apps, show, review, log: trace, frames, risk })
async function command(goal, endpoint) {
  refresh()
  if (ignoredSpeech) {
    av.cancel('manual')
    trace({ event: 'utterance', text: goal, role: 'ignored', reason: 'manual' }, speechRequest)
    reviews.empty()
    return
  }
  if (!drawing && reviews.final(goal)) {
    picker.cancel()
    live.cancel('review')
    stream.cancel('review')
    av.cancel('review')
    return
  }
  cancel('speech')
  const id = ++request
  if (stopWords.has(goal.toLowerCase().trim())) {
    trace({ event: 'utterance', text: goal, contextTurns: dialog.turns })
    return pause()
  }
  const spoken = endpoint.allowHistory && !playback ? dialog.rememberSpeech(goal) : undefined
  const controller = (active = new AbortController())
  const signal = controller.signal
  let managed, prepared
  const sample = playback
  try {
    const liveAV = av.finishLive(endpoint, signal)
    if (drawing) {
      reviews.empty()
      trace({ event: 'utterance', text: goal, role: 'drawing' })
      show('Kleki · ' + goal)
      if (!av.paired) await liveAV.ready
      signal.throwIfAborted()
      const feedback = await studio.finish(goal, signal)
      if (!signal.aborted && feedback) {
        trace({ event: 'end', state: 'drawing', result: feedback }, id)
        show(feedback)
      }
      return
    }
    const early = Promise.all([stream.finish(goal), live.finish(goal)]).then((groups) => groups.flat())
    trace({ event: 'speech_final', text: goal, provider: endpoint.provider }, id)
    show('Terra · ' + goal)
    if (localAction(goal, apps) || (await early).length) picker.cancel()
    else
      managed = await picker.finish(goal, signal, (tool, windowSignal) => {
        if (tool === 'web_canvas') {
          trace({ event: 'workspace_sketch_start' }, id)
          prepared = prepareSketch(penBrain, goal, AbortSignal.any([signal, windowSignal]))
        }
      })
    signal.throwIfAborted()
    if (managed) {
      adopt(managed)
      dialog.input(goal, spoken)
      trace({ event: 'utterance', text: goal, role: 'desktop', workspace: 'web_canvas' }, id)
      managed.begin(id)
      const feedback = await managed.finish(goal, signal, prepared)
      signal.throwIfAborted()
      if (!feedback) throw Error('画布已中断')
      dialog.finish('drawing', feedback)
      trace({ event: 'end', state: 'drawing', result: feedback }, id)
      show(feedback)
      if (sample?.recordStart) {
        const surface = managed.surface
        await surface.snapshot(resolve('.debug/workspace.png'))
        const offset = Math.max(0, sample.recordStart - sample.start)
        const audio = sample.source.pcm.subarray(32 * offset)
        const video = await surface.exportRecording(
          audio.length ? audio : Buffer.alloc(3200),
          resolve('.debug/workspace.mp4'),
        )
        trace({ event: 'tab_saved', ...video, offsetMs: offset }, id)
      }
      return
    }
    if (sample) throw Error('测试语音未选择网页工具，已禁止操作其它窗口')
    const result = runTurn({
      control,
      dialog,
      goal,
      spoken,
      signal,
      early,
      liveAV,
      trace: (e) => trace(e, id),
    })
    const text = await result
    if (!signal.aborted) show(text)
  } catch (error) {
    if (!signal.aborted) {
      if (drawing || managed) studio?.cancel('failed')
      picker.cancel()
      if (managed) dialog.finish('failed', error.message)
      if (dialog.hold) reviews.empty()
      trace({ event: 'command_failed', reason: error.message }, id)
      show('暂停 · ' + error.message)
    }
  } finally {
    if (active === controller) {
      active = undefined
      bridge.send({ op: 'forget' })
      if (sample && sample === playback) await pause('语音测试已结束 · 点击开始语音可以接着说')
    }
  }
}
async function start() {
  if (stopping || exiting || opening) return
  if (listening) return pause()
  clearTimeout(preheatRelease)
  listening = true
  const id = ++generation
  const sample = oneShot
  oneShot = undefined
  show('正在检查录音、录屏和控制权限…')
  const p = await bridge.ask('permissions')
  if (id !== generation) return
  if (!p.ax || !p.screen) {
    await pause('请授予辅助功能和屏幕录制权限后重启')
    await bridge.ask('request')
    return
  }
  if (drawing) {
    await studio.surface.front()
    await studio.surface.check()
    if (id !== generation) return
  }
  show('正在加载本机 MiniCPM · 尚未开始录制')
  await av.warm()
  if (id !== generation) return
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
  if (drawing) penBrain.warm()
  else brain.warm()
  // Ensure the initial SCStream has delivered a real window sample before
  // advertising video readiness. Its bytes are discarded, not sent to Terra.
  const firstVideo = await bridge.ask('videoFrame').catch((error) => {
    trace({ event: 'av_frame_missed', reason: error.message })
    return null
  })
  if (id !== generation) return
  const videoReady = !!firstVideo?.jpeg
  if (drawing && firstVideo?.pid !== studio?.surface.pid) return pause('请切回 Terra 打开的 Kleki 窗口再试')
  if (!sample && !drawing) frames.start()
  trace({ event: 'av_ready', videoReady })
  const onSpeech = (e) => {
    if (id !== generation) return
    if (e.event === 'ready') {
      audioStarted
        .then(() => {
          if (id !== generation) return
          trace({ event: 'ready', provider: e.provider })
          show(
            videoReady
              ? drawing
                ? '画笔正在听 · 说想画什么，或直接说怎么改'
                : volcKey
                  ? '正在听 · 火山识别 + MiniCPM 音视频 · Esc 暂停'
                  : '正在听 · 本机识别 + MiniCPM 音视频 · Esc 暂停'
              : '请切到要操作的窗口再说 · 当前没有窗口视频',
          )
          refresh()
          if (sample) {
            const controller = new AbortController()
            playback = { controller, source: sample, start: Date.now() }
            trace({ event: 'fixture_start', durationMs: sample.pcm.length / 32 })
            sample
              .play((chunk) => {
                if (id !== generation) return
                captureAudio(chunk)
                recognizer.stdin.write(chunk)
              }, controller.signal)
              .then(() => {
                if (id === generation) trace({ event: 'fixture_end' })
              })
              .catch((err) => {
                if (id === generation) pause(err.message)
              })
          }
        })
        .catch((err) => {
          if (id === generation) pause(err.message)
        })
    } else if (e.event === 'onset') {
      if (drawing || studio?.turn || picker.state?.final) cancel('new_speech')
      reviews.onset()
      ignoredSpeech = false
      speechRequest = reviews.spokenId ? request : request + 1
      av.begin(speechRequest, e)
      if (drawing) studio.begin(speechRequest)
      else if (!reviews.current) {
        picker.begin(speechRequest)
        if (!dialog.question) {
          stream.begin(speechRequest)
          if (!sample) live.begin(speechRequest)
        }
      }
      refresh()
      if (!drawing) brain.warm()
      trace({ event: 'onset', reviewId: reviews.spokenId }, speechRequest)
      if (!reviews.current) show('正在听…')
    } else if (e.event === 'position') {
      if (!ignoredSpeech) av.advance(e)
    } else if (e.event === 'partial') {
      trace({ ...e, reviewId: reviews.spokenId }, speechRequest)
      if (!reviews.current && !ignoredSpeech) {
        if (drawing) {
          studio.partial(e)
          if (e.text) show('画笔 · ' + e.text)
        } else {
          stream.partial(e)
          if (e.flushing) live.partial(e)
          if (!dialog.question && !e.speculative && !e.flushing) {
            let local
            try {
              local = localAction(e.text || '', apps)
            } catch {
              local = true
            }
            if (!local) {
              picker.partial(e)
              live.partial(e)
            } else if (!live.state?.dispatched) live.cancel('local')
          }
          if (e.text) show(stream.caption(e.text))
        }
      }
    } else if (e.event === 'final' && e.text?.trim()) {
      command(e.text.trim(), e)
    } else if (e.event === 'empty' || e.event === 'final') {
      studio?.cancel('empty')
      picker.cancel()
      live.cancel('empty')
      stream.cancel('empty')
      av.cancel('empty')
      reviews.empty()
      trace({ event: 'empty_audio' })
      if (!reviews.current)
        show(active ? '继续执行…' : dialog.question ? '请回答 · ' + dialog.lines.at(-1).text : '正在听…')
    }
  }
  const recognizer = (asr = volcSpeech(onSpeech, {
    key: volcKey,
    context: async () => {
      const review = Boolean(reviews.current || reviews.spokenId)
      if (sample) return { review }
      const front = await bridge.ask('front')
      permitted(front.bundle)
      return { lines: dialog.speechLines, app: front.app, apps, review: review || !!reviews.current }
    },
    trace: (e) => {
      if (id !== generation) return
      trace(e, speechRequest ?? request)
      if (e.event === 'asr_fallback' && !reviews.current && !ignoredSpeech) show('本句使用本机识别')
    },
  }))
  if (!sample) {
    bridge.audio.on('data', captureAudio)
    bridge.audio.pipe(recognizer.stdin)
  }
  const audioStarted = sample ? Promise.resolve() : bridge.ask('listen')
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
  studio?.surface.detach()
  penBrain.close()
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
bridge.on('event', ({ event, message, reviewId }) => {
  if (event === 'quit') exit()
  else if (event === 'stop' && listening) pause()
  else if (event === 'micError' || event === 'recordError') pause(message)
  else if (event === 'drawing') toggleStudio()
  else if (event === 'toggle') start().catch((e) => pause(e.message))
  else if (event === 'approve') reviews.button(reviewId)
  else if (event === 'replay') replay()
  else if (event === 'reset') {
    picker.cancel()
    live.cancel('reset')
    stream.cancel('reset')
    cancel('reset')
    dialog.clear()
    if (!drawing && studio) {
      studio.cancel('reset')
      studio.surface.detach()
      studio = undefined
    }
    trace({ event: 'reset' })
    if (listening) pause('记忆已清空 · 录制已保存，点击开始语音')
    else show('记忆已清空 · 之前的本机回放仍保留')
  } else if (event === 'takeover' && listening && (active || dialog.turns || stream.current || av.turn)) {
    if (dialog.hold) {
      ignoredSpeech = true
      asr?.cancelTurn()
    }
    const changed = Boolean(active || stream.current) || dialog.lines.at(-1)?.boundary !== 'manual'
    studio?.cancel('manual')
    picker.cancel()
    live.cancel('manual')
    stream.cancel('manual')
    av.cancel('manual')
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
    studio?.cancel('closed')
    studio?.surface.detach()
    penBrain.close()
    picker.cancel()
    workspaceBrain.close()
    live.cancel('closed')
    frames.stop()
    risk.close()
    speechBrain.close()
    previewBrain.close()
    stream.cancel('closed')
    av.close()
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
show('预热中 · ' + speechNotice)
av.warm()
  .then(() => {
    if (!listening && !exiting && !stopping) {
      trace({ event: 'av_warm' })
      if (!opening) show(drawing ? 'Kleki 已就绪 · 点开始语音，说出你的修改' : '已就绪 · ' + speechNotice)
      preheatRelease = setTimeout(() => {
        if (listening || exiting) return
        av.close()
        show('待机 · ' + speechNotice)
      }, 300000)
      preheatRelease.unref()
    }
  })
  .catch(() => {
    if (!listening && !exiting && !stopping) show('本机模型未加载 · 点击开始语音重试')
  })
if (oneShot) start().catch((e) => pause(e.message))
else if (process.argv.includes('--kleki')) toggleStudio()
console.log('Terra Voice ready · ⌃⌥Space / Esc')
