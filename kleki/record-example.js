// Only the fresh, isolated test tab and our synthesized input are saved.
// Frame timestamps share the same monotonic origin as the ASR playback.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { execFileSync } from 'node:child_process'

export function recordExample(page, directory, clock) {
  const frames = []
  let running = true
  const task = (async () => {
    while (running) {
      const before = clock()
      const file = 'frame-' + frames.length + '.jpg'
      await page.screenshot({ path: join(directory, file), type: 'jpeg', quality: 92, timeout: 2500 })
      frames.push({ file, at: (before + clock()) / 2 })
      await delay(Math.max(0, before + 70 - clock()))
    }
  })()
  task.catch(() => {})
  return async (pcm, output) => {
    running = false
    await task
    if (!pcm) return
    const list = frames.flatMap(({ file, at }, i) => [
      "file '" + file + "'",
      'duration ' + ((frames[i + 1]?.at ?? at + 700) - (i ? at : 0)) / 1000,
    ])
    list.push("file '" + frames.at(-1).file + "'")
    writeFileSync(join(directory, 'frames.txt'), list.join('\n') + '\n')
    writeFileSync(join(directory, 'speech.pcm'), pcm)
    execFileSync(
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
        output,
      ],
      { cwd: directory },
    )
  }
}
