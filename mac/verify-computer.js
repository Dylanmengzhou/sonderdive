// Isolated test only: live voice providers and the production control loop,
// with browser mouse input bound to a temporary offline page. No OS events.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright'
import { readKey } from '../terra.js'
import { volcSpeech, readVolcKey } from './volc-speech.js'
import { fixtureSource } from './voice-fixture.js'
import { AVInput } from './av.js'
import { Brain } from './brain.js'
import { ComputerLoop } from './computer.js'

const form = process.argv[2] === '--form'
const utterance = form
  ? '请先把通知方式选成邮件，然后提醒时间我想想，改一下主意，通知方式换成短信，提醒时间选下午。'
  : process.argv[2] ||
    '请在这块白板的左边画一个三角形，然后在它的右边再画一个稍微小一点的圆形，两个图形之间留一点距离。'
const directory = await mkdtemp(join(tmpdir(), 'terra-computer-'))
const signal = AbortSignal.timeout(90000)
const ready = Promise.withResolvers(),
  ended = Promise.withResolvers(),
  failed = Promise.withResolvers()
signal.addEventListener('abort', () => failed.reject(Error('Test timeout')), { once: true })
failed.promise.catch(() => {})
const bounded = (p) => Promise.race([p, failed.promise])
let start,
  seq = 0,
  firstStroke,
  firstPlan,
  firstEncoded,
  firstCloud,
  firstInput,
  firstEffect,
  speechLeadMs,
  model,
  final,
  strokes = 0
const elapsed = () => Math.round(performance.now() - start)
const brain = new Brain(await readKey())
let computer, av, voice, browser, drag
const trace = (e) => {
  if (e.event === 'av_incomplete') console.log(JSON.stringify(e))
  if (e.event === 'av_encoded' && e.visual) firstEncoded ??= elapsed()
  if (e.event === 'live_plan') firstPlan ??= elapsed()
  if (e.event === 'asr_cloud_partial') firstCloud ??= elapsed()
  if (e.event === 'dispatch') firstInput ??= elapsed()
  if (e.event === 'stream_end') model ??= e.actualModel
  if (e.event === 'speech_final') {
    final = elapsed()
    speechLeadMs = e.speechLeadMs
  }
  if (['visual_assessment', 'observation', 'stream_end'].includes(e.event) && e.turn)
    console.log(
      JSON.stringify({
        event: e.event,
        turn: e.turn,
        actualModel: e.actualModel,
        evidence: e.evidence,
        alignment: e.alignment,
        coverage: e.pathCoverage,
        returnedTo: e.returnedTo,
      }),
    )
  if (e.event === 'end') ended.resolve(e.state)
  if (e.event === 'command_failed' || e.event === 'asr_fallback') failed.reject(Error(e.reason))
  if (
    ['dispatch', 'speech_final', 'live_plan', 'retry_decision', 'end', 'stream_cancelled'].includes(e.event)
  )
    console.log(
      JSON.stringify({
        ms: elapsed(),
        event: e.event,
        op: e.op,
        text: e.text,
        localHint: e.localHint,
        reason: e.reason,
        result: e.result,
        key: e.action?.key,
        error: e.error,
      }),
    )
}
try {
  const file = join(directory, 'test.wav')
  execFileSync(
    '/usr/bin/say',
    ['-v', 'Tingting', '--file-format=WAVE', '--data-format=LEI16@16000', '-o', file],
    { input: utterance, timeout: 15000 },
  )
  const source = fixtureSource(file)
  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 640, height: 448 } })
  await page.context().setOffline(true)
  if (form)
    await page.setContent(`<style>body{font:22px system-ui;padding:30px}fieldset{margin:24px;padding:22px}label{margin:18px}input{width:18px;height:18px}</style><h2>提醒设置</h2>
  <fieldset><legend>通知方式</legend><label><input type="radio" name="channel" value="message">短信</label><label><input type="radio" name="channel" value="email">邮件</label></fieldset>
  <fieldset><legend>提醒时间</legend><label><input name="when" type="radio" value="am">上午</label><label><input name="when" type="radio" value="pm">下午</label></fieldset>`)
  else
    await page.setContent(`<body style="margin:0;background:#eee;font:18px system-ui"><header style="padding:8px 18px">白板　　✎ 黑色画笔</header>
 <canvas width=640 height=400 style="display:block;background:white"></canvas>
 <script>
 const board=document.querySelector('canvas'), ctx=board.getContext('2d')
 ctx.lineWidth=3;ctx.lineJoin='round'
 const undo=[],redo=[]
 const snapshot=()=>ctx.getImageData(0,0,board.width,board.height)
 addEventListener('keydown',e=>{
   if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='z'){
     e.preventDefault()
     const [from,to]=e.shiftKey?[redo,undo]:[undo,redo]
     if(from.length){to.push(snapshot());ctx.putImageData(from.pop(),0,0)}
   }
 })
 board.onpointerdown=e=>{undo.push(snapshot());redo.length=0;board.setPointerCapture(e.pointerId);ctx.beginPath();ctx.moveTo(e.offsetX,e.offsetY)}
 board.onpointermove=e=>{if(e.buttons===1){ctx.lineTo(e.offsetX,e.offsetY);ctx.stroke()}}
 </script>`)
  const pixels = () =>
    page.evaluate(() => {
      const c = document.querySelector('canvas')
      if (!c) return document.querySelectorAll('input:checked').length
      const a = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
      let count = 0
      for (let i = 3; i < a.length; i += 4) if (a[i]) count++
      return count
    })
  const bridge = {
    send({ op }) {
      if (op === 'cancelComputer') drag?.abort()
    },
    async ask(op, { action } = {}) {
      if (op === 'computerFrame') {
        const jpeg = (await page.screenshot({ type: 'jpeg' })).toString('base64')
        return {
          app: 'Chromium',
          token: 'test',
          pid: 1,
          displayID: 1,
          width: 640,
          height: 448,
          seq: ++seq,
          jpeg,
        }
      }
      assert.equal(op, 'computer')
      if (action.op === 'drag') {
        const ctrl = (drag = new AbortController())
        const [p, ...rest] = action.points
        await page.mouse.move(...p)
        await page.mouse.down()
        try {
          for (const point of rest) {
            if (ctrl.signal.aborted) break
            await page.mouse.move(...point)
            if (!firstEffect && (await pixels()) > 0) firstEffect = elapsed()
          }
        } finally {
          await page.mouse.up()
          drag = undefined
        }
        strokes++
        if ((await pixels()) > 0) firstStroke ??= elapsed()
        if (ctrl.signal.aborted) return { ok: false, posted: true, reason: 'interrupted' }
      } else if (action.op === 'move') await page.mouse.move(action.x, action.y)
      else if (action.op === 'click') await page.mouse.click(action.x, action.y)
      else if (action.op === 'double') await page.mouse.dblclick(action.x, action.y)
      else if (action.op === 'right') await page.mouse.click(action.x, action.y, { button: 'right' })
      else if (action.op === 'scroll') await page.mouse.wheel(action.dx, action.dy)
      else if (action.op === 'key') {
        const keys = {
          cmd: 'Meta',
          ctrl: 'Control',
          option: 'Alt',
          shift: 'Shift',
          space: 'Space',
          enter: 'Enter',
          esc: 'Escape',
          backspace: 'Backspace',
        }
        await page.keyboard.press(
          action.key
            .split('+')
            .map((k) => keys[k] ?? k)
            .join('+'),
        )
      } else if (action.op === 'type') await page.keyboard.insertText(action.text)
      else throw Error('Unexpected test-page input: ' + action.op)
      if (form && !firstEffect && (await page.locator('input[value=email]').isChecked()))
        firstEffect = elapsed()
      return { ok: true }
    },
  }
  av = new AVInput({ bridge, trace, desktop: true })
  computer = new ComputerLoop({ bridge, brain, trace })
  let summary
  await bounded(Promise.all([av.warm(), brain.warm()]))
  voice = volcSpeech(
    (e) => {
      if (e.event === 'ready') return ready.resolve()
      if (e.event === 'onset') {
        if (computer.current || final) return failed.reject(Error('Unexpected segmentation'))
        computer.begin(1)
        av.begin(1, e)
      } else if (e.event === 'position') av.advance(e)
      else if (e.event === 'partial') computer.partial(e)
      else if (e.event === 'final') {
        summary = av.finish(e, signal)
        // Keep observing actual desktop results even if local interpretation fails.
        summary.catch((error) => console.log(JSON.stringify({ summaryError: error.message })))
        computer.final(e.text, {
          provider: e.provider,
          audiovisual: summary,
          voiceEndLagMs: e.voiceEndLagMs,
          voiceEndSample: e.voiceEndSample,
        })
      } else if (e.event === 'empty') failed.reject(Error('Empty audio'))
    },
    { key: await readVolcKey(), trace, context: () => ({ app: 'Chromium' }) },
  )
  voice.once('error', failed.reject)
  await bounded(ready.promise)
  start = performance.now()
  const [state] = await bounded(
    Promise.all([
      ended.promise,
      source.play((chunk) => {
        av.audio(chunk)
        voice.stdin.write(chunk)
      }, signal),
    ]),
  )
  const duration = source.pcm.length / 32
  const ink = await pixels()
  if (process.env.TERRA_TEST_CAPTURE) await page.screenshot({ path: '.debug/computer-check.png' })
  const selected = form
    ? await page.locator('input:checked').evaluateAll((items) => items.map((i) => i.value))
    : undefined
  const evidence = await bounded(summary)
  console.log(
    JSON.stringify({
      state,
      model,
      firstInput,
      firstEffect,
      speechLeadMs,
      selected,
      duration,
      firstPlan,
      firstCloud,
      firstEncoded,
      firstStroke,
      final,
      leadMs: Math.round(duration - firstEffect),
      strokes,
      ink,
      frames: evidence.frames,
      samples: evidence.samples,
    }),
  )
  assert.equal(state, 'done')
  assert.ok(firstCloud < duration && firstPlan < duration && firstEncoded < duration)
  assert.ok(firstEffect < duration && firstEffect < final && ink > 0 && evidence.frames > 0)
  if (form) assert.deepEqual(selected, ['message', 'pm'])
  else assert.ok(firstStroke < duration && strokes > 0)
} finally {
  voice?.kill()
  computer?.cancel('test_end')
  av?.close()
  brain.close()
  await browser?.close()
  await rm(directory, { recursive: true, force: true })
}
