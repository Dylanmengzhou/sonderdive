// The recognizer's final result must match a complete control phrase. Neither
// partial hypotheses nor text embedded in a longer instruction can grant consent.
const approvals = new Set(['确认执行', '确定执行', '我确认', '确认', '确认发送', 'confirm', 'iconfirm'])
const refusals = new Set(['不确认', '取消执行', '取消发送', '不要执行', '不要发送', 'cancel'])
function phrase(text) {
  const chars = Array.from(text.normalize('NFKC').toLowerCase()).filter((c) => c.trim())
  while (['。', '.', '!'].includes(chars.at(-1))) chars.pop()
  return chars.join('')
}

export class ReviewGate {
  sequence = 0
  current
  spokenId
  constructor({ dialog, trace, show, timeout = 20000, now = () => performance.now() }) {
    Object.assign(this, { dialog, trace, show, timeout, now })
  }
  prompt() {
    const { text, reviewId } = this.current
    this.show('待确认 · ' + text, reviewId)
  }
  request(text, signal) {
    signal.throwIfAborted()
    if (this.current) throw Error('上一步还在等待确认')
    const reviewId = ++this.sequence
    const expires = this.now() + this.timeout
    return new Promise((resolve, reject) => {
      const abort = () => finish('review_cancelled', 'abort')
      const timer = setTimeout(() => finish('review_expired', 'timeout'), this.timeout)
      const finish = (event, source) => {
        if (this.current?.reviewId !== reviewId) return false
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.current = undefined
        if (this.now() >= expires && source !== 'abort') {
          event = 'review_expired'
          source = 'timeout'
        }
        this.trace({ event, reviewId, source, text })
        if (event === 'approved') {
          this.show('已确认，正在核对窗口…')
          resolve({ reviewId, source })
          return true
        }
        reject(Error(event === 'review_expired' ? '确认已超时，请重新下达指令' : '该操作已取消'))
        return false
      }
      this.current = { text, reviewId, finish }
      signal.addEventListener('abort', abort, { once: true })
      this.trace({ event: 'confirm_prompt', reviewId, text, timeoutMs: this.timeout })
      this.prompt()
    })
  }
  button(reviewId) {
    if (!this.current || this.current.reviewId !== reviewId) return false
    return this.current.finish('approved', 'button')
  }
  onset() {
    this.spokenId = this.current?.reviewId
    this.dialog.begin()
  }
  empty() {
    this.spokenId = undefined
    this.dialog.resume()
  }
  // Returns false only when the caller should start a new command. Leave the
  // dispatch hold in place in that case until it cancels the old command.
  final(text) {
    const reviewId = this.spokenId
    this.spokenId = undefined
    const value = phrase(text)
    const approve = approvals.has(value)
    const refuse = refusals.has(value)
    const incomplete =
      this.current && value.length >= 2 && [...approvals].some((word) => word.startsWith(value))
    if (!approve && !refuse && !incomplete) return false
    this.trace({
      event: 'utterance',
      role: 'review',
      reviewId,
      text,
      characters: text.length,
      contextTurns: this.dialog.turns,
    })
    this.dialog.resume()
    if (!this.current || reviewId !== this.current.reviewId) {
      this.trace({ event: 'review_ignored', reviewId, reason: 'no_matching_prompt' })
      if (this.current) this.prompt()
      else this.show('当前没有待确认的操作')
    } else if (approve || refuse) {
      this.current.finish(approve ? 'approved' : 'review_cancelled', 'voice')
    } else {
      this.trace({ event: 'review_ignored', reviewId, reason: 'incomplete' })
      this.prompt()
    }
    return true
  }
}
