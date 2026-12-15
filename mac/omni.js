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

function launch(dir) {
  return spawn(join(local, 'build/bin/terra-omni'), [join(local, 'model'), '--desktop'], {
    cwd: dir,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin', TMPDIR: dir },
  })
}

// The native read loop is serial. Keep exactly one operation in flight, even
// across cancellations. An obsolete in-flight op must drain, but nothing else
// from the obsolete turn (including 'end' / token generation) can follow it.
export class Omni {
  sequence = 0
  constructor({ spawnWorker = launch, stallMs = 30000 } = {}) {
    Object.assign(this, { spawnWorker, stallMs })
  }
  warm() {
    if (this.instance) return this.instance.ready.promise
    const dir = mkdtempSync(join(tmpdir(), 'terra-omni-'))
    let child
    try {
      child = this.spawnWorker(dir)
    } catch (error) {
      dispose(dir)
      throw error
    }
    const ready = Promise.withResolvers()
    ready.promise.catch(() => {})
    const instance = (this.instance = { child, dir, ready })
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
          if (instance.loaded) return
          clearTimeout(instance.timer)
          instance.loaded = true
          ready.resolve()
          this.startNext(instance)
          return
        }
        const op = instance.busy
        if (!op || msg.turnId !== op.id) return
        const current = instance.active?.id === op.id ? instance.active : undefined
        if (msg.event === 'text' && op.kind === 'end') {
          current?.receive(msg)
          return
        }
        if (msg.event !== 'error' && msg.event !== op.expected) return lost()
        clearTimeout(instance.timer)
        instance.busy = undefined
        if (op.path) dispose(op.path)
        if (msg.event === 'started') current?.started.resolve()
        else current?.receive(msg)
        this.startNext(instance)
      } catch {
        lost()
      }
    })
    return ready.promise
  }
  startNext(instance) {
    const turn = instance.active
    if (!instance.loaded || instance.busy || !turn?.queued) return
    turn.queued = false
    this.send(instance, turn, { op: 'start', visual: true }, 'started')
  }
  send(instance, turn, payload, expected, path, written) {
    if (
      this.instance !== instance ||
      instance.active !== turn ||
      instance.busy ||
      !instance.child.stdin.writable
    )
      throw Error('音视频通道不可用')
    const id = turn.id
    const op = (instance.busy = { id, kind: payload.op, expected, path })
    // Ordinary cancellations and client deadlines leave the loaded model intact.
    // Only an actual native operation stalled with no completion triggers recovery.
    instance.timer = setTimeout(() => {
      if (instance === this.instance && instance.busy === op) this.close(Error('MiniCPM 进程未响应'))
    }, this.stallMs)
    instance.child.stdin.write(JSON.stringify({ turnId: id, ...payload }) + '\n', written)
  }
  begin(receive) {
    if (!this.instance) this.warm().catch(() => {})
    const instance = this.instance
    instance.active?.cancel()
    const started = Promise.withResolvers()
    started.promise.catch(() => {})
    const turn = {
      id: ++this.sequence,
      receive,
      started,
      queued: true,
      cancel() {
        if (instance.active !== turn) return
        instance.active = undefined
        started.reject(Error('音视频已中断'))
      },
    }
    instance.active = turn
    this.startNext(instance)
    return {
      push: async (pcm, image) => {
        await started.promise
        if (instance.active !== turn) throw Error('音视频已中断')
        const path = mkdtempSync(join(instance.dir, 'chunk-'))
        try {
          const audio = join(path, 'audio.wav')
          writeFileSync(audio, wave(pcm), { mode: 0o600 })
          let frame = ''
          if (image) {
            const b = Buffer.from(image, 'base64')
            checkFrame(b)
            frame = join(path, 'video.jpg')
            writeFileSync(frame, b, { mode: 0o600 })
          }
          // Don't claim submission while the request is still buffered in JS.
          await new Promise((resolve, reject) => {
            this.send(
              instance,
              turn,
              { op: 'push', units: [{ audio, frame }] },
              'encoded',
              path,
              (error) => (error ? reject(error) : resolve()),
            )
          })
        } catch (error) {
          dispose(path)
          throw error
        }
      },
      end: () => this.send(instance, turn, { op: 'end' }, 'done'),
      cancel: turn.cancel,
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
    i.active?.cancel()
  }
}
