import { Archive } from './archive.js'
import { AVInput } from './av.js'
import { Bridge } from './bridge.js'
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chromium } from 'playwright'
import { setTimeout as sleep } from 'node:timers/promises'
if (!process.argv.includes('--capture')) throw Error('此测试需要录制屏幕与麦克风，请显式使用 --capture')
process.umask(0o077)
const base = mkdtempSync(join(tmpdir(), 'terra-check-'))
const bridge = new Bridge(true)
const a = new Archive({ base })
const av = process.argv.includes('--av') ? new AVInput({ bridge, trace: () => {} }) : null
const controller = new AbortController()
try {
  const profile = await bridge.ask('permissions')
  assert.ok(profile.ax && profile.screen && profile.mic === 3)
  console.time('application catalog')
  const { apps } = await bridge.ask('catalog')
  console.timeEnd('application catalog')
  console.log('launch candidates', apps.length)
  assert.ok(apps.length)
  await av?.warm()
  const recording = await bridge.ask('recordStart', { directory: a.directory })
  a.event(0, { event: 'recording', ...recording })
  let started = false
  const onData = (chunk) => {
    a.audio(chunk)
    if (!av) return
    av.audio(chunk)
    const time = { startSample: 0, endSample: a.bytes / 2 }
    if (!started) {
      av.begin(1, time)
      started = true
    }
    av.advance(time)
  }
  bridge.audio.on('data', onData)
  await bridge.ask('listen')
  await sleep(1150)
  a.event(1, { event: 'utterance', text: '测试回放', contextTurns: 0 })
  await sleep(1200)
  await bridge.ask('mute')
  bridge.audio.off('data', onData)
  let evidence
  if (av) {
    const result = av.finish({ startSample: 0, endSample: a.bytes / 2 }, controller.signal)
    result.catch(() => {})
    // Stop recording before waiting on inference. Only local model counters
    // are printed. No live recording reaches a controller or cloud service.
    evidence = result
    await av.turn?.chain
  }
  const end = await bridge.ask('recordStop')
  if (evidence) {
    const { samples, frames } = await evidence
    assert.equal(samples, a.bytes / 2)
    assert.ok(frames > 0)
    console.log('Local AV device check', { samples, frames })
  }
  a.event(1, { event: 'recording_end', ...end })
  console.log(
    'recording',
    end.displays.map(({ width, height, bytes, durationMs }) => ({ width, height, bytes, durationMs })),
    a.bytes,
  )
  const html = await a.finish()
  const events = readFileSync(join(a.directory, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  const audioOrigin = events.find((e) => e.event === 'mic_start').at
  console.log('audio delay ms', audioOrigin - recording.startedAt)
  for (const file of ['mic.wav', ...recording.displays.map((x) => x.filename)]) {
    const path = join(a.directory, file)
    const meta = JSON.parse(
      execFileSync('ffprobe', [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_name,duration',
        '-of',
        'json',
        path,
      ]),
    )
    execFileSync('ffmpeg', ['-loglevel', 'error', '-xerror', '-i', path, '-f', 'null', '-'])
    console.log(file, meta.streams[0], (statSync(path).mode & 0o777).toString(8))
    assert.ok(+meta.streams[0].duration > 1.6)
    assert.equal(statSync(path).mode & 0o077, 0)
  }
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.goto(pathToFileURL(html).href)
    await page.waitForFunction(() => document.getElementById('audio').readyState >= 1, null, {
      timeout: 5000,
    })
    await page.locator('.row.voice').click()
    console.log(
      await page.evaluate(() => ({
        text: document.getElementById('words').textContent,
        videoDuration: document.getElementById('video').duration,
        audioTime: document.getElementById('audio').currentTime,
      })),
    )
    assert.equal(await page.locator('#words').innerText(), '测试回放')
  } finally {
    await browser.close()
  }
} finally {
  controller.abort()
  av?.close()
  await bridge.ask('mute').catch(() => {})
  await bridge.ask('recordStop').catch(() => {})
  bridge.close()
  rmSync(base, { recursive: true })
}
