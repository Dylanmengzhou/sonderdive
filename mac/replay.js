import { readFile, writeFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

// The player runs directly under file://. It has no network or server dependency.
function player() {
  const $ = (id) => document.getElementById(id)
  const events = JSON.parse($('events').textContent)
  const rec = events.find((e) => e.event === 'recording')
  const mic = events.find((e) => e.event === 'mic_start')
  const positive = (n) => Number.isFinite(n) && n > 0
  const fileOK = (name, ext) =>
    typeof name === 'string' &&
    name.endsWith(ext) &&
    Array.from(name).every((c) =>
      'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-'.includes(c),
    )
  const displays = (Array.isArray(rec?.displays) ? rec.displays : [])
    .map((d) => ({
      file: d?.filename || d?.file,
      start: [d?.startedAt, rec.startedAt, rec.at].find(positive),
    }))
    .filter((d) => fileOK(d.file, '.mp4'))
  const audio = $('audio'),
    video = $('video'),
    slider = $('seek')
  const starts = [events[0]?.at, mic?.at, ...displays.map((d) => d.start)].filter(positive)
  const origin = starts.length ? Math.min(...starts) : 0
  let end = Math.max(origin + 1, events.at(-1)?.at || 0, ...starts)
  const pad = (n) => String(n).padStart(2, '0')
  const format = (ms) => {
    const t = Math.max(0, Math.floor(ms / 100))
    return (
      [Math.floor(t / 36000), Math.floor(t / 600) % 60, Math.floor(t / 10) % 60].map(pad).join(':') +
      '.' +
      (t % 10)
    )
  }
  $('date').textContent = origin ? new Date(origin).toLocaleString('zh-CN', { hour12: false }) : '无记录'
  const labels = {
    partial: '临时转写',
    live_plan: '说话中规划',
    live_executed: '提前操作回执',
    speech_final: '最终转写',
    visual_assessment: 'Sol 对比画面',
    reconcile: '修正提前操作',
    asr_cloud_partial: '火山中间结果',
    asr_cloud_final: '火山最终转写',
    asr_local_final: '本机最终转写',
    asr_fallback: '转到本机识别',
    av_incomplete: '本机音视频摘要不完整',
    av_ready: '音视频就绪状态',
    stream_cancelled: '取消旧计划',
    stream_end: '本轮规划结束',
    input_interrupted: '输入中断',
    command_failed: '任务中断',
    early_candidate: '首步候选',
    early_plan: '提前判断应用',
    early_decision: '应用判断结果',
    early_dispatch: '说话中发出操作',
    early_executed: '提前操作回执',
    early_handoff: '衔接完整指令',
    early_cancelled: '撤销待执行步骤',
    early_skipped: '跳过提前操作',
    early_failure: '提前操作失败',
    early_reused: '沿用提前操作',
    early_duplicate: '拦截重复操作',
    starting: '开始',
    ready: '就绪',
    onset: '检测到说话',
    av_begin: '开始音视频输入',
    av_paired: '原声与窗口帧已配对',
    av_submitted: '已提交到本机模型',
    av_deferred: '等待音视频时继续规划',
    pen_begin: '语音画笔',
    pen_plan: '解析绘画要求',
    pen_decision: '画笔计划',
    pen_visible: '已检测到落笔',
    pen_rewind: '修改画稿',
    pen_stroke: '完成笔画',
    pen_verified: '已核对画布',
    pen_plan_error: '画笔计划出错',
    pen_failed: '画笔执行失败',
    pen_stop: '停笔',
    av_input: '本机音视频采样',
    av_encoded: 'MiniCPM 编码完成',
    av_result: 'MiniCPM 音视频理解',
    av_frame_missed: '视频采样中断',
    av_failed: '音视频失败',
    av_cancelled: '取消音视频输入',
    model_input: 'Terra 所见',
    manual: '手动接管',
    dispatch: '发出操作',
    native_return: '系统回执',
    pause: '暂停',
    recording_end: '录屏结束',
    mic_stop: '录音结束',
    confirm_prompt: '等待确认',
    approved: '确认',
    review_accepted: '已批准',
    review_required: '请求确认',
    review_verified: '原画面核对通过',
    review_cancelled: '已取消确认',
    review_expired: '确认超时',
    review_ignored: '未采纳确认',
    review_repeat: '已拦截重复操作',
    stale: '画面核对未通过',
    awaiting_answer: '等待回答',
    retry_decision: '重新推理',
    recording: '录屏',
    mic_start: '麦克风',
    utterance: '语音转写',
    decision: '模型决策',
    executed: '已执行',
    local: '本地操作',
    observation: '观察',
    end: '结束',
    failure: '错误',
    interrupted: '打断',
  }
  const group = (e) =>
    [
      'utterance',
      'partial',
      'speech_final',
      'asr_cloud_partial',
      'asr_cloud_final',
      'asr_local_final',
    ].includes(e.event)
      ? 'voice'
      : [
            'av_failed',
            'av_incomplete',
            'asr_fallback',
            'input_interrupted',
            'command_failed',
            'failure',
            'interrupted',
            'error',
            'stale',
            'review_expired',
            'review_repeat',
          ].includes(e.event)
        ? 'error'
        : [
              'decision',
              'executed',
              'local',
              'dispatch',
              'native_return',
              'av_input',
              'av_result',
              'model_input',
              'live_plan',
              'live_executed',
              'visual_assessment',
              'reconcile',
              'observation',
              'early_dispatch',
              'early_executed',
            ].includes(e.event)
          ? 'action'
          : 'other'
  const describe = (v) => (typeof v === 'string' ? v : JSON.stringify(v))
  const summary = (e) => {
    const a = e.action || {}
    return [
      e.speculative ? '预测文字' : '',
      e.name,
      e.actualModel || e.model,
      e.evidence,
      Number.isInteger(e.bestTurn) ? '保留第 ' + e.bestTurn + ' 轮' : '',
      Number.isInteger(e.returnedTo) ? '回到第 ' + e.returnedTo + ' 轮画面' : '',
      Number.isFinite(e.pathCoverage) ? '轨迹附近变化 ' + Math.round(100 * e.pathCoverage) + '%' : '',
      Number.isFinite(e.speechLeadMs)
        ? (e.speechLeadMs >= 0 ? '早于' : '晚于') + '估计尾音 ' + Math.abs(e.speechLeadMs) + ' ms'
        : '',
      Number.isFinite(e.leadMs) ? '早于最终转写 ' + e.leadMs + ' ms' : '',
      e.reviewId ? '确认 #' + e.reviewId : '',
      e.source === 'voice' ? '语音' : e.source === 'button' ? '按钮' : '',
      Number.isInteger(e.attempts) ? '采样 ' + e.attempts + ' 次' : '',
      e.app,
      e.op || a.op || (typeof a === 'string' ? a : ''),
      a.name,
      a.key,
      Number.isFinite(a.x) ? '(' + a.x + ', ' + a.y + ')' : '',
      a.text,
      e.text,
      e.summary,
      e.part,
      e.duringSpeech || e.beforeFinal ? '最终转写前' : '',
      e.changes?.length ? e.changes : '',
      Number.isFinite(e.samples) ? (e.samples / 16000).toFixed(2) + ' 秒原声' : '',
      Number.isFinite(e.frames) ? e.frames + ' 帧视频' : '',
      Number.isFinite(e.afterSpeechMs) ? '最终转写后 ' + e.afterSpeechMs + ' ms' : '',
      e.reason,
      e.result,
      e.state,
      e.changed === undefined ? '' : e.changed ? '画面变化' : '画面未变',
      Number.isFinite(e.modelMs) ? Math.round(e.modelMs) + ' ms' : '',
    ]
      .filter(Boolean)
      .map(describe)
      .join(' · ')
  }
  const rows = [],
    voices = []
  let now = origin,
    running = false,
    rate = 1,
    last = 0,
    active = -1,
    selected = -1,
    spoken = -1
  function select(i) {
    rows[selected]?.classList.remove('selected')
    selected = i
    rows[i]?.classList.add('selected')
    const preview = events[i]?.preview
    $('frame').hidden = !fileOK(preview, '.jpg')
    if (!$('frame').hidden) $('frame').src = './' + preview
    $('detail').textContent = JSON.stringify(events[i], null, 2) || '没有事件'
  }
  events.forEach((e, i) => {
    const row = document.createElement('button')
    row.className = 'row ' + group(e)
    const time = document.createElement('time'),
      tag = document.createElement('b'),
      body = document.createElement('span')
    time.textContent = format(e.at - origin)
    tag.textContent = Object.hasOwn(labels, e.event) ? labels[e.event] : String(e.event)
    body.textContent = summary(e)
    row.append(time, tag, body)
    row.onclick = () => {
      jump(e.at)
      select(i)
    }
    $('list').append(row)
    rows.push(row)
    if (e.event === 'utterance') voices.push(e)
  })
  function filter() {
    let total = 0
    const mode = $('mode').value
    rows.forEach((row, i) => {
      row.hidden = mode !== 'all' && group(events[i]) !== mode
      if (!row.hidden) total++
    })
    $('count').textContent = total + ' 条'
  }
  $('mode').onchange = filter
  filter()
  function latest(array) {
    let lo = 0,
      hi = array.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (array[mid].at <= now) lo = mid + 1
      else hi = mid
    }
    return lo - 1
  }
  function render() {
    slider.max = end - origin
    slider.value = now - origin
    $('clock').textContent = format(now - origin) + ' / ' + format(end - origin)
    const i = latest(events)
    if (i !== active) {
      rows[active]?.classList.remove('active')
      active = i
      rows[i]?.classList.add('active')
      if ($('follow').checked && rows[i] && !rows[i].hidden) {
        rows[i].scrollIntoView({ block: 'nearest' })
        select(i)
      }
    }
    const v = latest(voices)
    if (v !== spoken) {
      spoken = v
      const e = voices[v]
      $('words').textContent = e?.text || '暂无语音'
      const context = e?.context ?? e?.contextTurns
      $('context').textContent = context ? describe(context) : '无历史上下文'
    }
  }
  function sync(media, start, force) {
    if (!media.hasAttribute('src') || media.error || media.readyState < 1) return
    const target = (now - start) / 1000
    const inside = target >= 0 && target < media.duration
    if (!inside || !running) media.pause()
    if (force || (!media.seeking && Math.abs(media.currentTime - target) > 0.22 && inside)) {
      media.currentTime = Math.min(Math.max(0, target), media.duration)
    }
    media.playbackRate = rate
    if (inside && running && media.paused && !media.ended) {
      media.play().catch((err) => {
        if (err.name !== 'AbortError') $('notice').textContent = '媒体播放受限，请暂停后再播放'
      })
    }
  }
  function update(force) {
    const d = displays[$('display').selectedIndex]
    if (d) sync(video, d.start, force)
    if (mic) sync(audio, mic.at, force)
    render()
  }
  function jump(t) {
    now = Math.min(end, Math.max(origin, t))
    last = performance.now()
    update(true)
  }
  function tick() {
    if (!running) return
    const t = performance.now()
    now = Math.min(end, now + (t - last) * rate)
    last = t
    if (now >= end) toggle(false)
    else {
      update(false)
      requestAnimationFrame(tick)
    }
  }
  function toggle(value) {
    running = value
    $('play').textContent = running ? '暂停' : '播放'
    if (running && now >= end) now = origin
    last = performance.now()
    update(true)
    if (running) requestAnimationFrame(tick)
  }
  function load(media, file, start) {
    media.pause()
    media.onloadedmetadata = () => {
      if (Number.isFinite(media.duration)) end = Math.max(end, start + media.duration * 1000)
      update(true)
    }
    media.onerror = () => {
      $(media.id + 'Status').textContent = '无法读取 ' + file
    }
    $(media.id + 'Status').textContent = ''
    media.src = './' + file
  }
  displays.forEach((d, i) => $('display').add(new Option('显示器 ' + (i + 1) + ' · ' + d.file, String(i))))
  $('display').onchange = () => {
    const d = displays[$('display').selectedIndex]
    if (d) load(video, d.file, d.start)
  }
  if (displays.length) $('display').onchange()
  else {
    $('display').hidden = true
    $('videoStatus').textContent = '无录屏，可查看时间线'
  }
  if (mic && fileOK(mic.file || 'mic.wav', '.wav')) load(audio, mic.file || 'mic.wav', mic.at)
  else $('audioStatus').textContent = '无麦克风录音'
  $('play').onclick = () => toggle(!running)
  slider.oninput = () => jump(origin + Number(slider.value))
  $('speed').onchange = () => {
    rate = Number($('speed').value)
    update(false)
  }
  $('mute').onchange = () => {
    audio.muted = !$('mute').checked
  }
  document.addEventListener('keydown', (e) => {
    if (e.target !== document.body) return
    if (e.code === 'Space') {
      e.preventDefault()
      toggle(!running)
    }
    if (e.key === 'ArrowRight') jump(now + 5000)
    if (e.key === 'ArrowLeft') jump(now - 5000)
  })
  select(events.length ? 0 : -1)
  render()
}

const page = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src 'self' file:; img-src 'self' file:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Terra · 本地回放</title>
<style>
:root{color-scheme:dark;font:14px/1.5 system-ui;color:#edefef;background:#101215;--a:#80e4c2;--line:#303339}
*{box-sizing:border-box}body{margin:0 auto;max-width:1800px}header,.bar{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
header{padding:17px 24px;border-bottom:1px solid var(--line)}h1,h2{margin:0;font-size:16px}h1{font-size:20px}header small{color:var(--a)}
#date,#display,#mode{margin-left:auto}main{display:grid;grid-template-columns:minmax(0,1fr) minmax(320px,31%);gap:22px;padding:20px 24px}
section,aside{min-width:0}video{width:100%;max-height:57vh;display:block;background:#030405;border-radius:7px}
button,select{font:inherit;color:inherit;cursor:pointer;background:#262930;border:1px solid #383c43;border-radius:6px;padding:6px 12px}
button:hover{background:#34383e}#play{background:var(--a);color:#102e25;font-weight:600;min-width:70px}
input{accent-color:var(--a)}#seek{width:100%;cursor:pointer;margin:13px 0}time,#clock{font:13px ui-monospace,monospace;color:#b9c1cd}
.status{color:#f1b58e}#words{font-size:18px;overflow-wrap:anywhere;margin:8px 0 12px;white-space:pre-wrap}
article,details{margin-top:18px;padding-top:14px;border-top:1px solid var(--line)}summary{cursor:pointer;color:#a7b1bb}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.6 ui-monospace,monospace;color:#c1cbd4;max-height:30vh;overflow:auto}
aside{border-left:1px solid var(--line);padding-left:18px}#list{overflow:auto;max-height:calc(100vh - 165px);margin-top:14px}
.row{display:grid;grid-template-columns:96px minmax(0,1fr);text-align:left;gap:4px;align-items:center;width:100%;padding:11px 9px;border:0;border-bottom:1px solid var(--line);border-radius:0;background:transparent;overflow-wrap:anywhere}
.row[hidden]{display:none}.row span{grid-column:1/-1;color:#cacfd6;max-height:64px;overflow:auto}.row span:empty{display:none}
.row.voice b{color:var(--a)}.row.action b{color:#90baf9}.row.error b{color:#ff9891}.row.active{background:#213532}.row.selected{box-shadow:inset 3px 0 var(--a)}
@media(max-width:850px){main{grid-template-columns:1fr;padding:14px}aside{border:0;padding:0}#list{max-height:52vh}}
</style></head>
<body><header><h1>Terra · 调试回放</h1><small>仅限本机</small><span id="date"></span><select id="display" aria-label="显示器"></select></header>
<main><section><video id="video" muted playsinline preload="metadata"></video><audio id="audio" preload="metadata"></audio>
<div class="status"><span id="videoStatus"></span> <span id="audioStatus"></span> <span id="notice"></span></div>
<input id="seek" type="range" aria-label="时间轴" min="0" max="1" value="0" step="1">
<div class="bar"><button id="play">播放</button><time id="clock"></time>
<select id="speed" aria-label="播放速度"><option value=".5">0.5×</option><option value="1" selected>1×</option><option value="1.5">1.5×</option><option value="2">2×</option></select>
<label><input id="mute" type="checkbox" checked> 麦克风</label></div>
<article><h2>语音转写</h2><div id="words">暂无语音</div><details open><summary>此前上下文</summary><pre id="context">无历史上下文</pre></details>
<details open><summary>事件详情</summary><img id="frame" alt="本轮模型所见" style="max-width:100%" hidden><pre id="detail"></pre></details></article></section>
<aside><div class="bar"><h2>时间线</h2><span id="count"></span><select id="mode" aria-label="筛选事件">
<option value="all">全部</option><option value="voice">转写</option><option value="action">动作</option><option value="error">异常与打断</option></select>
<label><input type="checkbox" id="follow" checked> 跟随</label></div><div id="list"></div></aside></main>`

export async function writeReplay(directory) {
  const data = await readFile(join(directory, 'events.jsonl'), 'utf8')
  const events = []
  for (const line of data.split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line)
      if (Number.isFinite(e?.at) && typeof e.event === 'string') events.push(e)
    } catch {
      /* Preserve usable records if the final line was interrupted. */
    }
  }
  events.sort((a, b) => a.at - b.at)
  const json = JSON.stringify(events).replaceAll('<', '\\u003c')
  const html =
    page +
    '<script id="events" type="application/json">' +
    json +
    '</script><script>(' +
    player.toString() +
    ')()</script></body></html>'
  const output = join(directory, 'replay.html')
  const temp = join(directory, '.replay-' + randomUUID() + '.tmp')
  try {
    await writeFile(temp, html, { mode: 0o600, flag: 'wx' })
    await rename(temp, output)
    return output
  } finally {
    await unlink(temp).catch(() => {})
  }
}
