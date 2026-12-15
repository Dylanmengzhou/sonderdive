import { open } from 'node:fs/promises'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const usage = `node mac/logs.js [--limit N] [--request N] [--follow] [--json]
默认显示最近 60 条本地事件。内容可能包含私人语音转写和应用信息。
  --request N   仅显示最新会话的第 N 个请求
  --limit N     首次显示的事件条数，范围 1 至 1000
  --follow      持续显示新增事件，按 Ctrl+C 结束
  --json        每行输出一条完整的 JSON 记录`

function number(value, min, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value)
  if (!value || !Number.isSafeInteger(n) || n < min || n > max || String(n) !== value) throw Error()
  return n
}

function options() {
  const { values } = parseArgs({
    options: {
      limit: { type: 'string', default: '60' },
      request: { type: 'string' },
      follow: { type: 'boolean', short: 'f' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  const request = values.request === undefined ? undefined : number(values.request, 0)
  return { ...values, limit: number(values.limit, 1, 1000), request }
}

// Keep offsets by file identity. Rename on rotation preserves the pending bytes,
// including partial UTF-8 characters, and the new file starts at zero.
class Reader {
  offsets = new Map()

  async poll(accept) {
    for (const name of ['voice.1.jsonl', 'voice.jsonl']) {
      let file
      try {
        file = await open(new URL('../.debug/' + name, import.meta.url), 'r')
        const { dev, ino, size } = await file.stat()
        const identity = dev + ':' + ino
        let cursor = this.offsets.get(identity)
        if (!cursor || size < cursor.offset) {
          cursor = { offset: 0, pending: Buffer.alloc(0) }
        }
        // A rename may occur between opening the old and new path. Retain one
        // extra cursor so the moved file is not replayed on the next poll.
        this.offsets.delete(identity)
        this.offsets.set(identity, cursor)
        if (this.offsets.size > 3) this.offsets.delete(this.offsets.keys().next().value)
        while (cursor.offset < size) {
          const remaining = Math.min(size - cursor.offset, 64 * 1024)
          const { buffer, bytesRead } = await file.read(
            Buffer.alloc(remaining),
            0,
            remaining,
            cursor.offset,
          )
          if (!bytesRead) break
          cursor.offset += bytesRead
          const bytes = Buffer.concat([cursor.pending, buffer.subarray(0, bytesRead)])
          let start = 0
          for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
            const raw = bytes.toString('utf8', start, end)
            start = end + 1
            let event
            try {
              event = JSON.parse(raw)
            } catch {
              continue
            }
            if (typeof event?.event === 'string' && typeof event.session === 'string') await accept(event)
          }
          cursor.pending = bytes.subarray(start)
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      } finally {
        await file?.close()
      }
    }
  }
}

// Transcribed text and model output must not control the terminal.
function short(value, limit = 220) {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '')
  let out = ''
  for (const char of text) {
    if (out.length >= limit) return out + '…'
    const code = char.codePointAt(0)
    out += code < 32 || (code >= 127 && code <= 159) || code === 8232 || code === 8233 ? ' ' : char
  }
  return out
}

const clock = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  fractionalSecondDigits: 3,
  hourCycle: 'h23',
})

function format(e) {
  const stamp = Number.isFinite(e.at) && Math.abs(e.at) <= 8.64e15 ? clock.format(e.at) : '--'
  const parts = [
    stamp,
    short(e.session, 8),
    '#' + short(e.request ?? '-'),
    e.turn && '第' + short(e.turn) + '步',
    e.reviewId && '确认 #' + short(e.reviewId),
    e.source === 'voice' ? '语音' : e.source === 'button' ? '按钮' : '',
    Number.isInteger(e.attempts) ? '采样 ' + e.attempts + ' 次' : '',
  ]
  parts.push(short(e.event, 50))
  if (e.event === 'utterance') {
    parts.push('上下文 ' + short(e.contextTurns ?? e.context?.length ?? 0) + ' 轮', short(e.text))
  } else {
    parts.push(
      short(e.app),
      short(e.name),
      short(e.action ?? e.op),
      short(e.state),
      short(e.reason ?? e.result ?? e.text ?? e.summary),
    )
    if (e.event === 'av_result')
      parts.push(e.frames + ' 帧', e.samples + ' 个样本', e.afterSpeechMs + ' ms')
    if (e.speculative) parts.push('预测文字')
    if (Number.isFinite(e.leadMs)) parts.push('早于最终转写 ' + e.leadMs + ' ms')
    if (e.frame) parts.push('帧 ' + short(e.frame, 16))
    if (Number.isFinite(e.modelMs)) parts.push('模型 ' + e.modelMs + ' ms')
    if (Number.isFinite(e.ms)) parts.push('累计 ' + e.ms + ' ms')
  }
  return parts.filter(Boolean).join('  ')
}

async function main(opts) {
  const reader = new Reader()
  const recent = []
  let session
  async function print(e) {
    const line = opts.json ? JSON.stringify(e) : format(e)
    if (!process.stdout.write(line + '\n')) await once(process.stdout, 'drain')
  }
  const matches = (e) => opts.request === undefined || e.request === opts.request
  await reader.poll((e) => {
    if (opts.request !== undefined && session !== e.session) recent.length = 0
    session = e.session
    if (matches(e)) recent.push(e)
    if (recent.length > opts.limit) recent.shift()
  })
  for (const e of recent) await print(e)
  if (!recent.length && !opts.json) console.error('暂无匹配的本地事件。')
  while (opts.follow) {
    await sleep(250)
    await reader.poll((e) => {
      if (matches(e)) return print(e)
    })
  }
}

process.stdout.on('error', (e) => process.exit(e.code === 'EPIPE' ? 0 : 1))
let opts
try {
  opts = options()
} catch {
  console.error(usage)
  process.exitCode = 2
}
if (opts?.help) console.log(usage)
else if (opts) {
  try {
    await main(opts)
  } catch {
    console.error('无法读取本地调试记录，请检查访问权限。')
    process.exitCode = 1
  }
}
