import { setTimeout as sleep } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { validate } from './terra.js'

const digest = (frame) => createHash('sha256').update(frame).digest('hex').slice(0, 12)
const elapsed = (start) => Math.round(performance.now() - start)

// One outstanding inference. Observe concurrently, keep only the newest frame.
// A fresh sample at commit time prevents dispatch from a superseded observation.
export async function run({ goal, signal, screen, decide, report, maxCalls = 8 }) {
  const start = performance.now()
  const { width, height } = screen
  const history = []
  let latest,
    frames = 0,
    revision = 0,
    inFlight,
    retries = 0,
    closed = false
  async function capture() {
    if (!inFlight) {
      inFlight = screen
        .capture()
        .then((frame) => {
          frames++
          if (!latest?.equals(frame)) revision++
          latest = frame
        })
        .finally(() => {
          inFlight = null
        })
    }
    await inFlight
    return latest
  }
  const poll = setInterval(() => {
    if (!closed && !signal.aborted && !inFlight) capture().catch(() => {})
  }, 200)
  try {
    for (let turn = 1; turn <= maxCalls; turn++) {
      signal.throwIfAborted()
      const frame = await capture()
      signal.throwIfAborted()
      const observed = revision
      const meta = { turn, frame: digest(frame), frames, ms: elapsed(start) }
      report({ event: 'observe', ...meta })
      const time = performance.now()
      let result
      try {
        result = await decide({ goal, history, frame, width, height, signal })
      } catch (e) {
        signal.throwIfAborted()
        if (retries >= 1 || !(e.retryable || e.name === 'TimeoutError' || e.cause?.code)) throw e
        retries++
        report({ event: 'retry', turn })
        await sleep(500, undefined, { signal })
        continue
      }
      signal.throwIfAborted()
      const { actions, usage, model } = result
      report({
        event: 'decision',
        turn,
        model,
        latency: elapsed(time),
        frames,
        input: usage?.input_tokens,
        output: usage?.output_tokens,
      })
      if (!validate(actions, width, height)) {
        report({ event: 'invalid', turn })
        if (retries++ >= 1) throw Error('模型动作无效，已停止')
        continue
      }
      if (inFlight) await inFlight
      const current = await capture()
      signal.throwIfAborted()
      if (observed !== revision) {
        report({ event: 'stale', turn, frame: digest(current) })
        continue
      }
      for (const a of actions) {
        signal.throwIfAborted()
        if (a.op === 'done' || a.op === 'blocked') {
          report({ event: a.op, turn, frames, ms: elapsed(start), frame: digest(current) })
          return a
        }
        if (a.op === 'wait') await sleep(400, undefined, { signal })
        else await screen.execute(a, signal)
        history.push(a)
        const detail = a.op === 'type' ? { op: a.op, length: a.text.length } : a
        report({ event: 'executed', turn, ...detail, ms: elapsed(start) })
      }
      await sleep(100, undefined, { signal })
    }
    throw Error('达到请求上限，未能确认完成')
  } finally {
    closed = true
    clearInterval(poll)
    if (inFlight) await inFlight.catch(() => {})
  }
}
