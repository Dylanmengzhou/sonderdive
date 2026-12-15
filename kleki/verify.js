// Real site and model, fresh browser profile, paced synthesized speech.
// No real mic, Safari content, system actions or third-party chat. Temporary
// native MP4s are removed even if the timing or correctness checks fail.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { openSurface } from './surface.js'
import { recordExample } from './record-example.js'
import { Studio } from './studio.js'
import { Brain } from '../mac/brain.js'
import { readKey } from '../terra.js'
import { Bridge, root, speech } from '../mac/bridge.js'
import { AVInput } from '../mac/av.js'

process.umask(0o077)
const brain = new Brain(await readKey())
const changing = process.argv.includes('--changing')
const phrases = changing
  ? ['请给我画一个苹果再把叶子改成红色然后把它改成蓝色还是蓝色比较好']
  : ['请你帮我画一个苹果然后把这个苹果上面的叶子改成绿色', '再把这个苹果整体缩小一点']
const clips = phrases.map((phrase) =>
  execFileSync(
    'voice/.venv/bin/python',
    [
      '-B',
      '-c',
      'import sys;sys.path.insert(0,"voice");from benchmark import synthesize;sys.stdout.buffer.write(synthesize(sys.argv[1]))',
      phrase,
    ],
    { cwd: root },
  ),
)
const directory = mkdtempSync(join(tmpdir(), 'terra-pen-'))
let surface,
  bridge,
  asr,
  av,
  studio,
  started,
  job,
  stopMovie,
  id = 0
const times = []
const clock = () => Math.round(performance.now() - started)
function trace(e, request) {
  if (
    ![
      'pen_plan',
      'pen_decision',
      'pen_visible',
      'pen_verified',
      'pen_rewind',
      'pen_plan_error',
      'pen_failed',
      'av_input',
      'av_encoded',
      'av_result',
      'av_failed',
      'av_frame_missed',
    ].includes(e.event)
  )
    return
  const entry = {
    at: clock(),
    request,
    event: e.event,
    text: e.text,
    op: e.op,
    changes: e.changes,
    visible: e.ink,
    frames: e.frames,
    samples: e.samples,
    visual: e.visual,
    beforeFinal: e.beforeFinal,
    reason: e.reason,
  }
  times.push(entry)
  console.log(JSON.stringify(entry))
}
try {
  const ready = Promise.withResolvers()
  bridge = new Bridge(true)
  av = new AVInput({ bridge, trace, scope: (f) => f.pid === surface?.pid })
  const warm = Promise.all([av.warm(), brain.warm(), ready.promise])
  asr = speech((e) => {
    if (e.event === 'ready') return ready.resolve()
    if (!job) return
    if (e.event === 'onset') {
      av.begin(id, e)
      studio.begin(id)
    }
    if (e.event === 'position') av.advance(e)
    if (e.event === 'partial') studio.partial(e)
    if (e.event === 'final') {
      const signal = AbortSignal.timeout(25000)
      const input = av.finishLive(e, signal)
      console.log(JSON.stringify({ event: 'final', text: e.text, at: clock() }))
      const rendered = studio.finish(e.text, signal).then(async (value) => {
        if (stopMovie) {
          await sleep(450)
          await stopMovie(clips[id - 1], join(root, '.debug', 'Kleki-voice.mp4'))
          stopMovie = null
        }
        return value
      })
      job.resolve(Promise.all([rendered, input.result]))
    }
    if (e.event === 'empty') job.reject(Error('empty speech'))
  })
  await warm
  surface = await openSurface()
  await surface.page.bringToFront()
  studio = new Studio({ surface, brain, trace, show: () => {}, available: () => av.connected })
  for (let i = 0; i < 30 && (await bridge.ask('front')).pid !== surface.pid; i++) await sleep(100)
  assert.equal((await bridge.ask('front')).pid, surface.pid, 'Kleki is not foreground')
  await bridge.ask('recordStart', { directory })
  await bridge.ask('videoFrame', { pid: surface.pid })
  for (const pcm of clips) {
    job = Promise.withResolvers()
    const input = Buffer.concat([pcm, Buffer.alloc(28800)])
    id++
    started = performance.now()
    if (process.argv.includes('--movie') && id === 1)
      stopMovie = recordExample(surface.page, directory, clock)
    const pump = async () => {
      for (let i = 0; i < input.length; i += 640) {
        await sleep(Math.max(0, started + i / 32 - performance.now()))
        const chunk = input.subarray(i, i + 640)
        av.audio(chunk)
        asr.stdin.write(chunk)
      }
    }
    const [[message, meta]] = await Promise.all([job.promise, pump()])
    const mark = times.find((e) => e.event === 'pen_visible' && e.request === id)
    const leadMs = mark ? Math.round(pcm.length / 32 - mark.at) : null
    console.log(
      JSON.stringify({
        message,
        leadMs,
        id,
        frames: meta.frames,
        samples: meta.samples,
        parts: studio.doc.strokes.length,
      }),
    )
    const leaf = studio.doc.strokes.find((s) => s.part === '叶子')
    console.log('leaf', leaf?.color)
    assert.ok(meta.frames > 0 && meta.samples > 0)
    if (changing) {
      const rgb = [1, 3, 5].map((i) => parseInt(leaf?.color.slice(i, i + 2), 16))
      assert.ok(rgb[2] > rgb[0] && rgb[2] > rgb[1], 'latest requested color missing')
    }
    if (id === 1) {
      assert.ok(leadMs > 0 && mark.beforeFinal, 'Ink appeared too late')
      assert.ok(studio.doc.strokes.length > 0)
    }
    await surface.page.screenshot({
      path: join(root, '.debug', (changing ? 'changed-' : 'voice-drawing-') + id + '.png'),
    })
    job = null
  }
} finally {
  await stopMovie?.().catch(() => {})
  studio?.cancel('end')
  await bridge?.ask('recordStop').catch(() => {})
  av?.close()
  bridge?.close()
  asr?.kill()
  brain.close()
  await surface?.close()
  rmSync(directory, { recursive: true, force: true })
}
