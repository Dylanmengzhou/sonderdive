import { maxActions } from './action-stream.js'

// Generation and the independent checks run concurrently. Only the tail may
// mutate the desktop. Failure, stale observations and takeover close admission
// immediately, including for callbacks that arrive after transport shutdown.
export async function dispatchStream({ signal, produce, check, execute, trace, observe }) {
  const local = new AbortController()
  const work = AbortSignal.any([signal, local.signal])
  const end = Promise.withResolvers(),
    cancelled = Promise.withResolvers()
  const asError = (error) => (error instanceof Error ? error : Error('并行操作中断'))
  let tail = Promise.resolve(),
    count = 0,
    result,
    failure,
    completed = false,
    busy = false
  const stop = (value, error) => {
    if (local.signal.aborted) return
    result = value
    failure = error
    local.abort()
    cancelled.resolve({})
    end.resolve()
  }
  const abort = () => stop(null, signal.reason)
  signal.throwIfAborted()
  signal.addEventListener('abort', abort, { once: true })
  const remove = observe?.(() => {
    if (busy || work.aborted) return false
    stop('replan')
    return true
  })
  const enqueue = (a, index = count) => {
    if (work.aborted) return
    if (index !== count || index >= maxActions) throw Error('动作顺序或数量无效')
    count++
    trace({ event: 'stream_action', action: a, op: a.op, index, beforeEnd: !completed })
    // Await even a quick rejection here to prevent unhandled parallel errors.
    const checked = Promise.resolve()
      .then(() => {
        work.throwIfAborted()
        return check(a, index, work)
      })
      .then(
        (value) => ({ value }),
        (error) => ({ error: asError(error) }),
      )
    tail = tail
      .then(async () => {
        const { value, error } = await Promise.race([checked, cancelled.promise])
        if (work.aborted) return
        if (error) throw error
        // Control messages require a completed envelope, and an observation
        // from before a mutation can never attest to its outcome.
        if (['recall', 'ask', 'wait', 'done', 'blocked'].includes(a.op)) {
          if (index) return stop('replan')
          await end.promise
          if (work.aborted) return
          if (count !== 1) throw Error('计划含有冲突的结束指令')
        }
        busy = true
        try {
          const disposition = await execute(a, index, value, work)
          if (disposition !== undefined) stop(disposition)
        } finally {
          busy = false
        }
      })
      .catch((error) => stop(null, asError(error)))
  }
  try {
    const generation = Promise.resolve()
      .then(() => {
        work.throwIfAborted()
        return produce(enqueue, work)
      })
      .then((reply) => {
        if (work.aborted) return
        completed = true
        if (!count) for (const a of reply.actions ?? [reply.action]) enqueue(a)
        trace({ event: 'stream_end', count, tier: reply.tier, tokens: reply.usage?.total_tokens })
        end.resolve()
      })
      .catch((error) => stop(null, asError(error)))
    await Promise.race([generation, end.promise])
    await tail
    signal.throwIfAborted()
    if (failure) throw failure
    return result
  } finally {
    remove?.()
    signal.removeEventListener('abort', abort)
    if (!completed) trace({ event: 'stream_cancelled', count })
    local.abort()
  }
}

// One Brain has a single active socket transaction. Give concurrent checkers
// different connections and reuse them across turns, capped by batch size.
export class RiskPool {
  clients = new Set()
  free = []
  constructor(create) {
    this.create = create
  }
  async assess(options) {
    const client = this.free.pop() ?? (this.clients.size < maxActions && this.create())
    if (!client) return 'review'
    this.clients.add(client)
    try {
      const signal = AbortSignal.any([options.signal, AbortSignal.timeout(2600)])
      const { action } = await client.plan({ ...options, signal })
      signal.throwIfAborted()
      return action.op
    } finally {
      if (this.clients.has(client)) this.free.push(client)
    }
  }
  close() {
    for (const client of this.clients) client.close()
    this.clients.clear()
    this.free.length = 0
  }
}
