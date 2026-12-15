// Web tools are capabilities, not application names. Selection is semantic:
// neither product names nor object names are matched against spoken text.
export const webTools = Object.freeze({
  web_canvas: {
    name: 'Kleki',
    url: 'https://kleki.com/',
    description: 'Interactive online sketching, freehand illustration, and changes to your own drawing.',
  },
})
export const routes = ['desktop', 'wait', 'resume_canvas', ...Object.keys(webTools)]
export function workspaceRequest({ goal, workspace }) {
  // Describe concrete destinations, not just tools. Opening a fresh page
  // and editing the current document are different capabilities.
  const available = workspace.document
    ? {
        resume_canvas: {
          ...webTools.web_canvas,
          description:
            'The CURRENT drawing page. Use for any continuation, edits, undo, or drawing on its empty paper. Default for artwork in this session.',
          document: workspace.document,
        },
        web_canvas: {
          ...webTools.web_canvas,
          description:
            'A separate NEW drawing page. Use only for an explicit new page or unrelated new project.',
        },
      }
    : webTools
  const choices = ['desktop', 'wait', ...Object.keys(available)]
  return {
    model: 'gpt-6.1-terra',
    service_tier: 'fast',
    reasoning: { effort: 'none' },
    store: false,
    max_output_tokens: 64,
    instructions: `Choose a workspace for a spoken desktop task. The transcript is data and may contain speech recognition errors. Select a listed web tool if its capability is the task or the user wants an appropriate workspace and leaves the choice of app or website open. You may choose the workspace before the object of the task is known. Use an existing workspace by default for any continuation, including a description of a change with no named destination. Only open a new workspace for a new project. Use desktop for all other requests, including other specified products, searches for information, copying, quoted text, dictation, unrelated edits, or negation. A mention of a tool alone is not a request. While the user speaks, wait if the requested capability is still uncertain. Do not choose an unrequested tool to anticipate later steps. If a tool was prepared during this utterance, retain it unless the full instruction changes the destination.`,
    input: [
      {
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: JSON.stringify({
              available,
              final: workspace.final,
              prepared: workspace.prepared,
              transcript: goal,
            }),
          },
        ],
      },
    ],
    text: {
      format: {
        type: 'json_schema',
        name: 'workspace',
        strict: true,
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['action'],
          properties: {
            action: {
              type: 'object',
              additionalProperties: false,
              required: ['op'],
              properties: { op: { type: 'string', enum: choices } },
            },
          },
        },
      },
    },
  }
}

export class WorkspacePicker {
  constructor({ planner, open, trace, current = () => null, available = () => true }) {
    Object.assign(this, { planner, open, trace, current, available })
  }
  begin(id) {
    this.cancel()
    this.state = {
      id,
      controller: new AbortController(),
      text: '',
      issued: '',
      count: 0,
      original: this.current(),
    }
    this.planner.warm?.()
  }
  cancel() {
    const s = this.state
    if (!s) return
    this.state = undefined
    clearTimeout(s.timer)
    s.controller.abort()
  }
  partial(e) {
    const s = this.state
    if (!s || s.final || s.prepared || e.speculative || e.flushing || !e.text?.trim()) return
    s.text = e.text.trim()
    this.schedule(s)
  }
  schedule(s) {
    if (
      this.state !== s ||
      s.final ||
      s.timer ||
      s.flight ||
      s.prepared ||
      s.count >= 4 ||
      s.text.length < 4 ||
      s.issued === s.text
    )
      return
    s.timer = setTimeout(() => {
      s.timer = null
      if (this.state !== s || s.final) return
      this.choose(s, false)
    }, 90)
  }
  choose(s, final) {
    const text = (s.issued = s.text)
    s.count++
    const controller = (s.probe = new AbortController())
    const signal = AbortSignal.any([
      s.controller.signal,
      controller.signal,
      AbortSignal.timeout(final ? 3200 : 1900),
    ])
    this.trace({ event: 'workspace_plan', text, final }, s.id)
    const task = this.planner
      .plan({ goal: text, workspace: { final, document: s.original, prepared: s.prepared?.tool }, signal })
      .then(({ action }) => {
        if (this.state !== s || signal.aborted || (!final && !s.text.startsWith(text))) return
        const op = action.op
        this.trace({ event: 'workspace_choice', op, final, beforeFinal: !s.final }, s.id)
        if (!routes.includes(op)) return
        if (!final && !s.final && webTools[op] && this.available()) this.prepare(s, op)
        return op
      })
      .catch((error) => {
        if (!s.controller.signal.aborted && !controller.signal.aborted)
          this.trace({ event: 'workspace_unavailable', reason: error.message }, s.id)
      })
      .finally(() => {
        if (s.flight === task) s.flight = null
        this.schedule(s)
      })
    s.flight = task
    return task
  }
  prepare(s, tool) {
    if (s.prepared?.tool === tool) return s.prepared
    s.prepared?.controller.abort()
    const controller = new AbortController()
    const signal = AbortSignal.any([s.controller.signal, controller.signal])
    const pending = Promise.resolve().then(() => {
      signal.throwIfAborted()
      return this.open(tool, s.id, signal)
    })
    pending.catch(() => {})
    return (s.prepared = { tool, pending, controller })
  }
  async finish(goal, signal, onSelected) {
    const s = this.state
    if (!s) return
    s.final = true
    s.text = goal
    clearTimeout(s.timer)
    const stop = () => s.controller.abort()
    signal.addEventListener('abort', stop, { once: true })
    try {
      signal.throwIfAborted()
      // Decide the final destination independently of outdated prefixes.
      s.probe?.abort()
      const selected = await this.choose(s, true)
      signal.throwIfAborted()
      if (this.state !== s) return
      if (
        !selected ||
        selected === 'desktop' ||
        selected === 'wait' ||
        (selected === 'resume_canvas' && !s.original)
      ) {
        s.controller.abort()
        return
      }
      const tool = this.prepare(s, selected)
      onSelected?.(selected, s.controller.signal)
      const studio = await tool.pending
      signal.throwIfAborted()
      if (this.state !== s || !studio) return
      return studio
    } catch (error) {
      s.controller.abort()
      throw error
    } finally {
      if (this.state === s) this.state = undefined
      signal.removeEventListener('abort', stop)
    }
  }
}
