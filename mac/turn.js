import { contextWindow } from './context.js'

// Keep each command's trace and memory bound to its own cancellation signal.
export async function runTurn({ control, dialog, goal, signal, trace, early, audiovisual }) {
  signal.throwIfAborted()
  const context = dialog.input(goal)
  trace({
    event: 'utterance',
    text: goal,
    characters: goal.length,
    contextTurns: dialog.turns - 1,
    ...contextWindow(context),
  })
  let status
  try {
    const [completed, evidence] = await Promise.all([early ?? [], audiovisual])
    if (audiovisual && (!evidence?.summary?.trim() || !(evidence.frames > 0) || !(evidence.samples > 0)))
      throw Error('音视频输入不完整，本轮暂停')
    signal.throwIfAborted()
    const result = await control.run(goal, signal, {
      early: completed,
      audiovisual: evidence,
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
  }
}
