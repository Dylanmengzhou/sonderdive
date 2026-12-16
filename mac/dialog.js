// In-memory lifetime is the conversation, independent of microphone and planner lifetimes.
// Keep transcript, dispatch receipts and reported results distinct. Never replay coordinates or approvals.
export class Dialog {
  lines = []
  speechLines = []
  turns = 0
  question = false
  hold
  release
  begin() {
    if (!this.hold)
      this.hold = new Promise((resolve) => {
        this.release = resolve
      })
  }
  resume() {
    this.release?.()
    this.hold = this.release = undefined
  }
  async wait(signal) {
    while (this.hold) {
      signal.throwIfAborted()
      const { promise, resolve } = Promise.withResolvers()
      signal.addEventListener('abort', resolve, { once: true })
      try {
        await Promise.race([this.hold, promise])
      } finally {
        signal.removeEventListener('abort', resolve)
      }
    }
    signal.throwIfAborted()
  }
  clear() {
    this.lines = []
    this.speechLines = []
    this.turns = 0
    this.question = false
    this.resume()
  }
  // ASR may need a turn before the planner accepts it, including when interrupted
  // or drawing. Share its receipt list so later privacy filters see input actions.
  rememberSpeech(text) {
    const line = { role: 'user', text }
    this.speechLines.push(line)
    return line
  }
  input(text, spoken) {
    const context = this.lines.slice()
    this.lines.push(spoken?.text === text ? spoken : { role: 'user', text })
    this.turns++
    this.question = false
    this.resume()
    return context
  }
  record({ kind, app, op, key, name, text, reason, changed }) {
    const line = this.lines.at(-1)
    if (line?.role !== 'user') return
    const activity = (line.activity ??= [])
    activity.push({ kind, app, op, key, name, text, reason, changed })
  }
  ask(text) {
    this.lines.push({ role: 'assistant', text })
    this.question = true
  }
  finish(kind, text) {
    if (!this.question && kind) this.lines.push({ role: 'assistant', kind, text })
  }
  boundary(kind) {
    if (!this.lines.length) return
    const last = this.lines.at(-1)
    if (last.boundary === kind) return
    last.boundary = kind
  }
}
