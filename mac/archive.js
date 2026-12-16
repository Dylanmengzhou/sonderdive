import {
  closeSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  statfsSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { writeReplay } from './replay.js'
import { serializeEvent } from './audit.js'

export const archiveRoot = fileURLToPath(new URL('../.debug/recordings', import.meta.url))
export function ensureSpace(directory) {
  const { bavail, bsize } = statfsSync(directory)
  if (bavail * bsize < 1024 ** 3) throw Error('磁盘可用空间不足 1 GiB，已停止录制')
}

function wav(bytes) {
  const h = Buffer.alloc(44)
  h.write('RIFF')
  h.writeUInt32LE(36 + bytes, 4)
  h.write('WAVEfmt ', 8)
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20)
  h.writeUInt16LE(1, 22)
  h.writeUInt32LE(16000, 24)
  h.writeUInt32LE(32000, 28)
  h.writeUInt16LE(2, 32)
  h.writeUInt16LE(16, 34)
  h.write('data', 36)
  h.writeUInt32LE(bytes, 40)
  return h
}

export class Archive {
  bytes = 0
  lastHeader = 0
  ended = false
  constructor({ secret, base = archiveRoot } = {}) {
    this.secret = secret
    this.session = randomUUID()
    mkdirSync(base, { recursive: true, mode: 0o700 })
    const stat = lstatSync(base)
    if (!stat.isDirectory() || stat.uid !== process.getuid()) throw Error('本地录制目录不安全')
    chmodSync(base, 0o700)
    ensureSpace(base)
    this.directory = join(
      base,
      new Date().toISOString().replaceAll(':', '-') + '-' + this.session.slice(0, 8),
    )
    mkdirSync(this.directory, { mode: 0o700 })
    this.events = openSync(join(this.directory, 'events.jsonl'), 'wx', 0o600)
  }
  frames = new Set()
  event(request, event) {
    if (this.ended) return
    if (
      ['av_input', 'live_plan', 'model_input', 'review_required', 'review_verified', 'stale'].includes(
        event.event,
      ) &&
      event.image
    ) {
      const hash = createHash('sha256').update(event.image).digest('hex')
      const file = 'frame-' + hash + '.jpg'
      if (!this.frames.has(hash)) {
        writeFileSync(join(this.directory, file), Buffer.from(event.image, 'base64'), {
          flag: 'wx',
          mode: 0o600,
        })
        this.frames.add(hash)
      }
      event = { ...event, preview: file }
    }
    writeFileSync(
      this.events,
      serializeEvent(
        { ...event, at: event.at ?? Date.now(), request, session: this.session },
        this.secret,
      ) + '\n',
    )
  }
  audio(chunk) {
    if (this.ended) return
    if (this.fd === undefined) {
      this.fd = openSync(join(this.directory, 'mic.wav'), 'wx', 0o600)
      writeSync(this.fd, wav(0))
      this.event(0, {
        event: 'mic_start',
        at: Date.now() - Math.round(chunk.length / 32),
        file: 'mic.wav',
      })
    }
    if (this.bytes + chunk.length > 0xfffffff0 - 44) throw Error('单次录音达到 WAV 上限')
    writeFileSync(this.fd, chunk)
    this.bytes += chunk.length
    if (this.bytes - this.lastHeader >= 32000) {
      writeSync(this.fd, wav(this.bytes), 0, 44, 0)
      this.lastHeader = this.bytes
    }
  }
  async finish() {
    if (this.ended) return
    this.ended = true
    try {
      if (this.fd !== undefined) {
        try {
          writeSync(this.fd, wav(this.bytes), 0, 44, 0)
        } finally {
          closeSync(this.fd)
        }
      }
    } finally {
      closeSync(this.events)
    }
    await writeReplay(this.directory)
    return join(this.directory, 'replay.html')
  }
}
