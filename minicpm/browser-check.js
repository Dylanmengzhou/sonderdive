// Offline browser acceptance test. The model and UI are real. Both sensors are synthetic.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:19745/')
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) && base.protocol === 'http:')
const local = name => new URL('./.local/' + name, import.meta.url)
const crop=process.argv.includes('--crop')
const [audio, frame] = await Promise.all(
  (crop?['tests/chat.wav','tests/chat-source.jpg']:['samples/a.wav', 'samples/a.jpg']).map(file => readFile(local(file), 'base64')),
)
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 960 }, permissions: [], serviceWorkers: 'block',
  })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', route =>
    new URL(route.request().url()).origin === base.origin ? route.continue() : route.abort(),
  )
  // Never fall back to any native getUserMedia/getDisplayMedia implementation.
  await page.addInitScript(({ audio, frame }) => {
    const state = window.fixture = { tracks: [], calls: [] }
    const capture = (kind, stream) => {
      state.calls.push(kind)
      state.tracks.push(...stream.getTracks())
      return stream
    }
    const fake = {
      async getUserMedia() {
        const ctx = new AudioContext()
        await ctx.resume()
        const source = ctx.createBufferSource()
        source.buffer = await ctx.decodeAudioData(Uint8Array.from(atob(audio), c => c.charCodeAt(0)).buffer)
        const dest = ctx.createMediaStreamDestination()
        source.connect(dest)
        source.start(ctx.currentTime + .08)
        const timer = setInterval(() => {
          if (!dest.stream.active) {
            clearInterval(timer)
            ctx.close()
          }
        }, 100)
        return capture('mic', dest.stream)
      },
      async getDisplayMedia() {
        const img = new Image()
        img.src = 'data:image/jpeg;base64,' + frame
        await img.decode()
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        const ctx = canvas.getContext('2d')
        const stream = canvas.captureStream(10)
        ctx.drawImage(img, 0, 0)
        const timer = setInterval(() => {
          if (!stream.active) clearInterval(timer)
          else ctx.drawImage(img, 0, 0)
        }, 100)
        return capture('window', stream)
      },
    }
    for (const [key, value] of Object.entries(fake)) {
      Object.defineProperty(MediaDevices.prototype, key, { value, writable: false, configurable: false })
    }
  }, { audio, frame })

  await page.goto(base.href, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => document.querySelector('#sample:enabled'), undefined, { timeout: 90000 })
  assert.deepEqual(await page.evaluate(() => window.fixture.calls), [])

  async function complete(test, started) {
    await page.waitForFunction(() => {
      const byId = id => document.getElementById(id)
      return !byId('error').hidden || (byId('progress').textContent.includes('完成') &&
        !byId('sample').disabled && byId('image').naturalWidth && byId('play').duration)
    }, undefined, { timeout: 180000 })
    const result = await page.evaluate(async () => {
      const el = id => document.getElementById(id)
      if (!el('error').hidden) throw Error(el('error').textContent)
      const img = el('image'), player = el('play')
      const wav = await (await fetch(player.src)).arrayBuffer()
      const pcm = new Int16Array(wav, 44)
      return {
        answer: el('answer').textContent.trim(), first: el('first').textContent, total: el('total').textContent,
        frames: el('frames').querySelectorAll('img').length || (img.naturalWidth ? 1 : 0),
        width: img.naturalWidth, height: img.naturalHeight, duration: player.duration,
        audible: pcm.some(n => Math.abs(n)>100), mediaVisible: !img.hidden && !player.hidden,
        sensors: window.fixture.calls, released: window.fixture.tracks.every(t => t.readyState === 'ended'),
      }
    })
    console.log(JSON.stringify({ test, ...result, wallMs: Math.round(performance.now() - started) }))
    assert.ok(result.answer && result.frames && result.duration > 0 && result.audible && result.mediaVisible)
    assert.ok(result.released)
    assert.deepEqual(errors, [])
    return result
  }

  const sampleStart = performance.now()
  await page.click('#sample')
  const sample = await complete('sample', sampleStart)
  assert.deepEqual(sample.sensors, [])
  await writeFile(local('panel.png'), await page.screenshot({ fullPage: true }), { mode: 0o600 })

  await page.click('#share')
  await page.waitForFunction(() => document.getElementById('live').videoWidth > 0, undefined, {timeout:10000})
  if (crop) {
    const box=await page.locator('#live').boundingBox()
    const top=box.y+(box.height-box.width*700/1200)/2
    await page.mouse.move(box.x+1,top+1)
    await page.mouse.down()
    await page.mouse.move(box.x+box.width*315/1200,top+box.width*540/1200,{steps:8})
    await page.mouse.up()
    assert.ok(await page.isVisible('#whole'))
    await writeFile(local('crop.png'),await page.screenshot({fullPage:true}))
  }
  const captureStart = performance.now()
  await page.click('#mic')
  await page.waitForFunction(() => window.fixture.calls.includes('mic') && !document.getElementById('meter').hidden,
    undefined, { timeout: 10000 })
  await page.waitForTimeout(crop?4700:4200)
  const progress=await page.textContent('#progress')
  console.log('before release',progress)
  await page.click('#mic')
  const capture = await complete('synthetic-window-and-mic', captureStart)
  if(crop)assert.ok(capture.width<330&&capture.height>420&&capture.height<=480)
  assert.deepEqual(capture.sensors, ['window', 'mic'])
  assert.ok(capture.duration > 3.5 && capture.duration < 6 && capture.width <= 640 && capture.height <= 480)
  assert.ok(capture.frames >= 4 && capture.frames <= 6)
} finally {
  await browser.close()
}
