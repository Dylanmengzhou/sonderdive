import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
export const root = fileURLToPath(new URL('../', import.meta.url))
export class Bridge extends EventEmitter {
  next = 0
  pending = new Map()
  constructor(quiet = false) {
    super()
    const child = (this.child = spawn('./mac/bin/terra', quiet ? ['--quiet'] : [], {
      cwd: root,
      stdio: ['pipe', 'pipe', 'inherit', 'pipe'],
    }))
    this.audio = child.stdio[3]
    this.audio.on('error', () => {})
    child.stdin.on('error', () => {})
    createInterface({ input: child.stdout }).on('line', (line) => {
      const data = JSON.parse(line)
      if (data.event) this.emit('event', data)
      else this.pending.get(data.id)?.(data)
    })
    child.on('error', () => {})
    child.on('close', () => {
      for (const cb of this.pending.values()) cb({ error: '原生窗口已关闭' })
      this.emit('closed')
    })
  }
  send(data) {
    if (this.child.stdin.writable) this.child.stdin.write(JSON.stringify(data) + '\n')
  }
  ask(op, args = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.next
      const timer = setTimeout(
        () => this.pending.get(id)?.({ error: 'Mac 操作超时', unknownResult: op === 'computer' }),
        op === 'listen'
          ? 45000
          : op === 'computer'
            ? 60000
            : ['recordStart', 'recordStop', 'catalog'].includes(op)
              ? 21000
              : 6500,
      )
      this.pending.set(id, (data) => {
        clearTimeout(timer)
        this.pending.delete(id)
        if (data.error) reject(Object.assign(Error(data.error), { unknownResult: data.unknownResult }))
        else resolve(data)
      })
      this.send({ ...args, op, id })
    })
  }
  close() {
    this.send({ op: 'exit' })
    this.child.stdin.end()
  }
}

export function speech(callback, { fastClock = false } = {}) {
  const args = ['voice/asr.py', '--clock']
  if (fastClock) args.push('--fast-clock', '--no-preview')
  const child = spawn('voice/.venv/bin/python', args, {
    cwd: root,
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  child.stdin.on('error', () => {})
  createInterface({ input: child.stdout }).on('line', (line) => callback(JSON.parse(line)))
  return child
}
