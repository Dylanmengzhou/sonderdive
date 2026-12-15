// Terra talks directly to its own local process. No microphone samples or
// window video go over HTTP, including the standalone playground's server.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { checkFrame, wave } from '../minicpm/media.js'

const local = fileURLToPath(new URL('../minicpm/.local/', import.meta.url))
function dispose(path) {
  try {
    rmSync(path, { recursive: true, force: true })
  } catch {}
}

export class Omni {
  sequence = 0
  warm() {
    if (this.instance) return this.instance.ready.promise
    const dir = mkdtempSync(join(tmpdir(), 'terra-omni-'))
    const child = spawn(join(local, 'build/bin/terra-omni'), [join(local, 'model'), '--desktop'], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin', TMPDIR: dir },
    })
    const ready = Promise.withResolvers()
    const instance = (this.instance = { child, dir, ready, files: new Map() })
    const lost = () => {
      if (instance === this.instance) this.close(Error('MiniCPM 进程不可用，请重启语音'))
    }
    instance.timer = setTimeout(lost, 60000)
    child.once('error', lost)
    child.stdin.on('error', lost)
    child.once('close', () => {
      dispose(dir)
      lost()
    })
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.instance !== instance) return
      try {
        const msg = JSON.parse(line)
        if (msg.event === 'ready') {
          clearTimeout(instance.timer)
          ready.resolve()
          return
        }
        const { turnId, index } = msg
        for (const [key, entry] of instance.files) {
          // Native stdin is ordered. A new start also fences a cancelled turn.
          if (
            entry.turnId < turnId ||
            (entry.turnId === turnId &&
              (msg.event === 'error' || (msg.event === 'encoded' && entry.index === index)))
          ) {
            dispose(key)
            instance.files.delete(key)
          }
        }
        if (turnId === instance.active?.id) instance.active.receive(msg)
      } catch {
        lost()
      }
    })
    return ready.promise
  }
  begin(receive) {
    // A prior worker crash only fails that turn. The new process accepts
    // queued stdin while it reloads, within the same bounded turn timeout.
    if (!this.instance) this.warm().catch(() => {})
    const instance = this.instance
    if (!instance) throw Error('MiniCPM 未就绪')
    const id = ++this.sequence
    instance.active = { id, receive }
    function send(payload) {
      if (instance.active?.id !== id || !instance.child.stdin.writable) throw Error('音视频已中断')
      instance.child.stdin.write(JSON.stringify({ turnId: id, ...payload }) + '\n')
    }
    send({ op: 'start', visual: true })
    let index = 0
    return {
      push(pcm, image) {
        const path = mkdtempSync(join(instance.dir, 'chunk-'))
        instance.files.set(path, { turnId: id, index: ++index })
        const audio = join(path, 'audio.wav')
        writeFileSync(audio, wave(pcm), { mode: 0o600 })
        let frame = ''
        if (image) {
          const b = Buffer.from(image, 'base64')
          checkFrame(b)
          frame = join(path, 'video.jpg')
          writeFileSync(frame, b, { mode: 0o600 })
        }
        send({ op: 'push', units: [{ audio, frame }] })
      },
      end() {
        send({ op: 'end' })
      },
      cancel() {
        if (instance.active?.id === id) instance.active = undefined
      },
    }
  }
  close(error = Error('MiniCPM 已关闭')) {
    const i = this.instance
    if (!i) return
    this.instance = undefined
    clearTimeout(i.timer)
    i.ready.reject(error)
    i.child.kill('SIGKILL')
    i.active?.receive({ event: 'error', message: error.message })
  }
}
