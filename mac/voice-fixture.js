// Feed synthetic or local PCM to the normal audio consumer, never the speakers.
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { readPCM } from '../minicpm/media.js'

const chunkMs = 20
const chunkBytes = 32 * chunkMs // 16 kHz, mono, signed 16-bit little endian
const silenceMs = 900

export function fixtureSource(path) {
  const pcm = readPCM(path)
  if (!pcm.length || pcm.length % 2) throw Error('测试 WAV 需要非空且完整的 PCM16 采样')
  return {
    pcm,
    async play(onChunk, signal) {
      signal?.throwIfAborted()
      const count = Math.ceil(pcm.length / chunkBytes) + silenceMs / chunkMs
      const start = performance.now()
      for (let i = 0; i < count; i++) {
        // Pace against the sample clock so callback time doesn't introduce drift.
        const remaining = start + (i + 1) * chunkMs - performance.now()
        if (remaining > 0) await sleep(remaining, undefined, { signal })
        signal?.throwIfAborted()
        const chunk = Buffer.alloc(chunkBytes)
        const offset = i * chunkBytes
        if (offset < pcm.length) pcm.copy(chunk, 0, offset, offset + chunkBytes)
        await onChunk(chunk)
        signal?.throwIfAborted()
      }
    },
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , output, text] = process.argv
  if (process.argv.length !== 4 || !output || !text?.trim()) {
    throw Error('用法：node mac/voice-fixture.js output.wav "文本"')
  }
  const path = resolve(output)
  execFileSync(
    '/usr/bin/say',
    ['-v', 'Tingting', '--file-format=WAVE', '--data-format=LEI16@16000', '-o', path],
    { input: text, timeout: 30000 },
  )
  const { pcm } = fixtureSource(path)
  console.log('已生成单声道 16 kHz PCM16 WAV，时长约 ' + Math.round(pcm.length / 32) + ' ms')
}
