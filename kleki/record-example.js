// Only the fresh, isolated test tab and our synthesized input are saved.
// Frame timestamps share the same monotonic origin as the ASR playback.
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const encode = promisify(execFile)
const maxMs = 120000

async function publish(output, extension, write) {
  if (typeof output !== 'string' || !isAbsolute(output) || extname(output).toLowerCase() !== extension)
    throw Error('请提供本机 ' + extension + ' 文件的绝对路径')
  const dir = mkdtempSync(join(dirname(output), '.terra-export-'))
  const file = join(dir, 'media' + extension)
  try {
    await write(file)
    chmodSync(file, 0o600)
    renameSync(file, output)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// Keep pixels in memory until the original tab and its bound JS handle have
// both passed the post-capture check. Never capture an active tab by index.
async function screenshot(page, check, options) {
  async function guard() {
    if (page.isClosed() || new URL(page.url()).origin !== 'https://kleki.com')
      throw Error('验收仅可采集原始 Kleki 页面')
    await check?.()
  }
  await guard()
  const bytes = await page.screenshot({ ...options, timeout: 2500 })
  await guard()
  return bytes
}

export function recordExample(page, directory, clock, check) {
  const frames = []
  let running = true
  async function frame() {
    const before = clock()
    const file = 'frame-' + frames.length + '.jpg'
    const bytes = await screenshot(page, check, { type: 'jpeg', quality: 92 })
    frames.push({ file, at: (before + clock()) / 2 })
    writeFileSync(join(directory, file), bytes)
    return before
  }
  const ready = frame()
  const task = (async () => {
    let before = await ready
    while (running) {
      await delay(Math.max(0, before + 70 - clock()))
      if (running) before = await frame()
    }
  })()
  task.catch(() => {})
  const stop = async (pcm, output) => {
    const end = clock()
    running = false
    await task
    if (pcm === undefined && output === undefined) return
    if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2 || pcm.length > 32 * maxMs)
      throw Error('请提供不超过 120 秒的 16 kHz 单声道 s16le 音频')
    const durationMs = Math.max(end, frames.at(-1).at + 40)
    const list = frames.flatMap(({ file, at }, i) => [
      "file '" + file + "'",
      'duration ' + ((frames[i + 1]?.at ?? durationMs) - (i ? at : 0)) / 1000,
    ])
    list.push("file '" + frames.at(-1).file + "'")
    writeFileSync(join(directory, 'frames.txt'), list.join('\n') + '\n')
    writeFileSync(join(directory, 'speech.pcm'), pcm)
    await publish(output, '.mp4', (file) =>
      encode(
        'ffmpeg',
        [
          '-loglevel',
          'error',
          '-y',
          '-f',
          'concat',
          '-safe',
          '1',
          '-i',
          'frames.txt',
          '-f',
          's16le',
          '-ar',
          '16000',
          '-ac',
          '1',
          '-i',
          'speech.pcm',
          '-vf',
          'fps=25,pad=ceil(iw/2)*2:ceil(ih/2)*2',
          '-c:v',
          'libx264',
          '-crf',
          '17',
          '-preset',
          'fast',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-movflags',
          '+faststart',
          file,
        ],
        { cwd: directory, timeout: 90000 },
      ),
    )
    return { frames: frames.length, durationMs: Math.round(durationMs) }
  }
  stop.ready = ready
  return stop
}

export function tabMedia(surface) {
  const { page } = surface
  let active,
    starting = false,
    retired = false
  const check = async () => {
    if (retired) throw Error('原始 Kleki 页面已关闭或变更')
    await surface.check()
  }
  async function finish(pcm, output) {
    const current = active
    active = null
    clearTimeout(current.timer)
    try {
      return await current.stop(pcm, output)
    } finally {
      rmSync(current.directory, { recursive: true, force: true })
    }
  }
  async function discard() {
    retired = true
    if (active) await finish()
  }
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) discard().catch(() => {})
  })
  return {
    discard,
    get starting() {
      return starting
    },
    async record() {
      if (active || starting) throw Error('Kleki 验收录像已启动')
      starting = true
      try {
        const { count, ink } = await surface.verify()
        await check()
        if (count !== 0 || ink !== 0) throw Error('仅可从空白 Kleki 画布启动录像')
        const directory = mkdtempSync(join(tmpdir(), 'terra-kleki-'))
        const startedAt = Date.now(),
          start = performance.now()
        const clock = () => performance.now() - start
        const stop = recordExample(page, directory, clock, check)
        const timer = setTimeout(() => finish().catch(() => {}), maxMs)
        active = { directory, stop, timer }
        await stop.ready
        if (!active) throw Error('Kleki 验收录像已中止')
        return { startedAt, elapsedMs: Math.round(clock()) }
      } catch (error) {
        if (active) await finish().catch(() => {})
        throw error
      } finally {
        starting = false
      }
    },
    async exportRecording(pcm, output) {
      if (starting || !active) throw Error('请先启动 Kleki 验收录像')
      if (pcm === undefined && output === undefined) throw Error('请提供音频和输出路径')
      return finish(pcm, output)
    },
    async snapshot(output) {
      await publish(output, '.png', async (file) => {
        const bytes = await screenshot(page, check, { type: 'png' })
        writeFileSync(file, bytes)
      })
    },
  }
}
