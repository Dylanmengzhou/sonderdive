import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const privateFields = new Set([
  'image',
  'jpeg',
  'thumb',
  'image_url',
  'audio',
  'pcm',
  'headers',
  'authorization',
  'apiKey',
  'screenshot',
  'clipboard',
  'token',
  'appID',
])
export function serializeEvent(data, secret) {
  const serialize = (key, value) => {
    if (privateFields.has(key) || Buffer.isBuffer(value) || value?.type === 'Buffer') return undefined
    if (typeof value !== 'string') return value
    if (value.startsWith('data:image/') || value.startsWith('data:audio/')) return undefined
    const safe = secret ? value.replaceAll(secret, '[redacted]') : value
    return safe
  }
  return JSON.stringify(data, serialize)
}
export function createAudit({
  dir = fileURLToPath(new URL('../.debug', import.meta.url)),
  secret,
  limit = 4 * 1024 * 1024,
} = {}) {
  const session = randomUUID()
  const file = join(dir, 'voice.jsonl')
  let failed = false
  return (request, event) => {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const meta = lstatSync(dir)
      if (!meta.isDirectory() || meta.uid !== process.getuid()) throw Error('unsafe directory')
      if ((meta.mode & 0o777) !== 0o700) chmodSync(dir, 0o700)
      const line =
        serializeEvent({ ...event, session, request, at: event.at ?? Date.now() }, secret) + '\n'
      if ((lstatSync(file, { throwIfNoEntry: false })?.size || 0) + Buffer.byteLength(line) > limit)
        renameSync(file, join(dir, 'voice.1.jsonl'))
      const fd = openSync(
        file,
        constants.O_NOFOLLOW | constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY,
        0o600,
      )
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1)
          throw Error('unsafe file')
        if ((stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600)
        writeFileSync(fd, line)
      } finally {
        closeSync(fd)
      }
      failed = false
      return true
    } catch {
      if (!failed) console.error('无法记录本机语音日志，请检查 .debug 目录权限和磁盘空间')
      failed = true
      return false
    }
  }
}
