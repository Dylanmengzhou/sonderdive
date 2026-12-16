import { contextWindow } from './context.js'

// Keep this state private to one command. Late summaries can inform subsequent
// plans within that command, but never mutate a request already in flight.
function followAV({ ready, result }, signal, trace) {
  const gate = Promise.withResolvers()
  let current,
    settled = false,
    closed = false
  const release = () => {
    clearTimeout(timer)
    gate.resolve()
  }
  const defer = (reason) => {
    current = undefined
    trace({ event: 'av_deferred', reason })
    release()
  }
  const timer = setTimeout(() => defer('ready_timeout'), 500)
  signal.addEventListener('abort', release, { once: true })
  function update(value, complete, failure) {
    if (closed || signal.aborted || settled) return
    const { frames, samples, summary, pending } = value ?? {}
    const full = typeof summary === 'string' && summary.trim().length > 0
    settled = complete || full
    if (failure) return defer(failure)
    if (
      !Number.isSafeInteger(frames) ||
      frames <= 0 ||
      !Number.isSafeInteger(samples) ||
      samples <= 0 ||
      (!full && (complete || pending !== true))
    ) {
      return defer('incomplete_evidence')
    }
    current = full ? { frames, samples, summary } : { frames, samples, pending: true }
    release()
  }
  // Observe both immediately, including when early navigation is still running.
  Promise.resolve(ready).then(
    (value) => update(value, false),
    () => update(null, false, 'submission_failed'),
  )
  Promise.resolve(result).then(
    (value) => update(value, true),
    () => update(null, true, 'summary_failed'),
  )
  return {
    ready: gate.promise,
    current: () => current,
    close() {
      closed = true
      current = undefined
      signal.removeEventListener('abort', release)
      release()
    },
  }
}

// Keep each command's trace and memory bound to its own cancellation signal.
export async function runTurn({
  control,
  dialog,
  goal,
  spoken,
  signal,
  trace,
  early,
  audiovisual,
  liveAV,
}) {
  signal.throwIfAborted()
  const context = dialog.input(goal, spoken)
  trace({
    event: 'utterance',
    text: goal,
    characters: goal.length,
    contextTurns: dialog.turns - 1,
    ...contextWindow(context),
  })
  const live = liveAV && !audiovisual ? followAV(liveAV, signal, trace) : undefined
  let status
  try {
    const [completed, evidence] = await Promise.all([early ?? [], audiovisual, live?.ready])
    if (audiovisual && (!evidence?.summary?.trim() || !(evidence.frames > 0) || !(evidence.samples > 0)))
      throw Error('音视频输入不完整，本轮暂停')
    signal.throwIfAborted()
    const result = await control.run(goal, signal, {
      early: completed,
      audiovisual: live ? live.current() : evidence,
      getAudiovisual: live?.current,
      trace,
      context,
      wait: (s) => dialog.wait(s),
      record: (entry) => dialog.record(entry),
      onQuestion: (text) => {
        dialog.ask(text)
        status = 'waiting'
      },
      outcome: (kind, text) => {
        dialog.finish(kind, text)
        status = kind
      },
    })
    signal.throwIfAborted()
    trace({ event: 'end', state: status ?? 'returned', result })
    return result
  } catch (error) {
    if (!signal.aborted) {
      dialog.finish('failed', error.message)
      trace({ event: 'failure', reason: error.message })
    }
    throw error
  } finally {
    live?.close()
  }
}
