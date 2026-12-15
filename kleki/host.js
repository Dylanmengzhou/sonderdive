// Keep a user's unsaved Kleki document alive if Terra is quit. The owner
// can close the browser normally after exporting it. No listening socket.
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openSurface } from './surface.js'
import { tabMedia } from './record-example.js'
const file = fileURLToPath(import.meta.url)
const operations = ['stroke', 'rewind', 'verify', 'check', 'front', 'record', 'exportRecording', 'snapshot']
if (process.argv[1] === file && process.send) {
  const post = (payload) => {
    if (process.connected) process.send(payload, () => {})
  }
  try {
    const surface = await openSurface({
      onClose: () => {
        post({ closed: true })
        if (process.connected) process.disconnect()
      },
    })
    const media = tabMedia(surface)
    process.once('disconnect', () => media.discard().catch(() => {}))
    let drawingStarted = false
    const handlers = {
      ...surface,
      front: () => surface.page.bringToFront(),
      record: () => {
        if (drawingStarted) throw Error('仅可在第一笔之前启动验收录像')
        return media.record()
      },
      exportRecording: media.exportRecording,
      snapshot: media.snapshot,
    }
    post({ ready: true, pid: surface.pid })
    process.on('message', async ({ id, op, args }) => {
      try {
        if (!operations.includes(op)) throw Error('无效的画笔命令')
        if (op === 'stroke') {
          if (media.starting) throw Error('请等待空白首帧')
          drawingStarted = true
        }
        const value = await handlers[op](...args)
        post({ id, value })
      } catch (e) {
        post({ id, error: e.message.split('\n')[0].slice(0, 140) })
      }
    })
    surface.page.once('close', () => surface.close().catch(() => {}))
  } catch (e) {
    post({ error: e.message.split('\n')[0] })
    if (process.connected) process.disconnect()
  }
}
export function connectWindow(onClose) {
  const child = fork(file, [], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced', // Send the synthesized PCM as a Buffer.
  })
  const pending = new Map()
  let seq = 0
  const ready = Promise.withResolvers()
  const timer = setTimeout(() => ready.reject(Error('打开 Kleki 超时')), 50000)
  const surface = {
    closed: false,
    detach: () => {
      if (child.connected) child.disconnect()
      child.unref()
    },
  }
  for (const op of operations) {
    surface[op] = (...args) =>
      new Promise((resolve, reject) => {
        if (!child.connected || surface.closed) return reject(Error('Kleki 窗口已关'))
        const id = ++seq
        const timeout = setTimeout(
          () => {
            pending.delete(id)
            reject(Error('Kleki 暂时无响应，已停笔'))
          },
          op === 'exportRecording' ? 100000 : 4500,
        )
        pending.set(id, ({ error, value }) => {
          clearTimeout(timeout)
          pending.delete(id)
          if (error) reject(Error(error))
          else resolve(value)
        })
        child.send({ op, id, args }, (e) => {
          if (e) pending.get(id)?.({ error: e.message })
        })
      })
  }
  function close() {
    if (surface.closed) return
    surface.closed = true
    clearTimeout(timer)
    ready.reject(Error('Kleki 窗口已关'))
    for (const reply of pending.values()) reply({ error: 'Kleki 窗口已关' })
    if (surface.pid) onClose?.(surface)
  }
  child.on('message', (msg) => {
    if (msg.ready) {
      clearTimeout(timer)
      surface.pid = msg.pid
      ready.resolve(surface)
    } else if (msg.closed) close()
    else if (msg.id) pending.get(msg.id)?.(msg)
    else if (msg.error) ready.reject(Error(msg.error))
  })
  child.on('error', close)
  child.on('disconnect', close)
  child.on('exit', close)
  return ready.promise
}
