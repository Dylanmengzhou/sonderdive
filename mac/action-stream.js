import { isDeepStrictEqual } from 'node:util'

export const maxActions = 5
const limit = 32 * 1024
const invalid = () => Object.assign(Error('Terra 的动作流格式无效，已停止'), { invalidStream: true })
const requireValue = (ok) => {
  if (!ok) throw invalid()
}

// Arrays are for structured numeric parameters such as pointer paths. Never
// look for action boundaries in text or allow nested command objects.
function* value(raw, depth) {
  if (raw !== '[' || !depth) return JSON.parse(raw)
  const list = []
  let token = yield
  if (token === ']') return list
  while (true) {
    list.push(yield* value(token, depth - 1))
    const separator = yield
    if (separator === ']') return list
    requireValue(separator === ',')
    token = yield
  }
}

function* envelope({ maxItems = maxActions, arrayDepth = 0, header }, acceptHeader) {
  requireValue((yield) === '{')
  if (header) {
    const fields = {}
    for (const [key, spec] of Object.entries(header)) {
      requireValue(JSON.parse(yield) === key && (yield) === ':')
      const item = JSON.parse(yield)
      requireValue(typeof item === 'string' && item.length > 0 && (!spec.enum || spec.enum.includes(item)))
      fields[key] = item
      requireValue((yield) === ',')
    }
    acceptHeader(fields)
  }
  requireValue(JSON.parse(yield) === 'actions' && (yield) === ':' && (yield) === '[')
  for (let i = 0; ; i++) {
    requireValue(i < maxItems && (yield) === '{')
    const action = {}
    while (true) {
      const key = JSON.parse(yield)
      requireValue(typeof key === 'string' && key !== '__proto__' && !Object.hasOwn(action, key))
      requireValue((yield) === ':')
      action[key] = yield* value(yield, arrayDepth)
      const separator = yield
      if (separator === '}') break
      requireValue(separator === ',')
    }
    const separator = yield action
    if (separator === ']') break
    requireValue(separator === ',')
  }
  requireValue((yield) === '}')
}

function decoder(options, accept, acceptHeader) {
  const { validate, placement, maxSize = limit } = options
  const parser = envelope(options, acceptHeader)
  let count = 0,
    terminal = false
  parser.next()
  let done = false,
    quoted = false,
    escape = false,
    size = 0,
    token = ''
  function consume(raw) {
    requireValue(!done)
    let step
    try {
      step = parser.next(raw)
    } catch {
      throw invalid()
    }
    done = step.done
    if (step.value) {
      requireValue(!terminal && validate(step.value))
      const position = placement?.(step.value)
      terminal = position === 'alone' || position === 'last'
      requireValue(position !== 'alone' || count === 0)
      count++
      accept(step.value, terminal)
    }
  }
  return {
    push(delta) {
      requireValue(typeof delta === 'string' && delta.length <= maxSize - size)
      size += delta.length
      for (const ch of delta) {
        if (quoted) {
          token += ch
          if (escape) escape = false
          else if (ch === '\\') escape = true
          else if (ch === '"') {
            quoted = false
            consume(token)
            token = ''
          }
        } else if (' \n\r\t{}[]:,'.includes(ch)) {
          if (token) consume(token)
          token = ''
          if ('{}[]:,'.includes(ch)) consume(ch)
        } else {
          requireValue(!done)
          if (ch === '"') {
            requireValue(!token)
            quoted = true
          }
          token += ch
        }
      }
    },
    end() {
      requireValue(done && !token)
    },
  }
}

export function actionStream(options) {
  const { onAction, signal } = options
  const emitted = []
  let callbackFailed = false
  const sequences = new Map()
  let ended = false
  function deliver(action) {
    signal.throwIfAborted()
    const index = emitted.length
    emitted.push(action)
    // Mutations by a consumer cannot invalidate the canonical prefix.
    try {
      onAction?.(structuredClone(action), index)
    } catch (error) {
      callbackFailed = true
      throw error
    }
    signal.throwIfAborted()
  }
  let header, heldState
  function confirmHeader(fields) {
    if (header) return requireValue(isDeepStrictEqual(fields, header))
    signal.throwIfAborted()
    header = fields
    try {
      options.onHeader?.({ ...fields })
    } catch (error) {
      callbackFailed = true
      throw error
    }
  }
  const partial = decoder(
    options,
    (action, terminal) => {
      if (terminal) heldState = action
      else deliver(action)
    },
    confirmHeader,
  )
  return {
    get count() {
      return emitted.length
    },
    get callbackFailed() {
      return callbackFailed
    },
    get prefix() {
      return structuredClone(emitted)
    },
    push(delta, sequence) {
      requireValue(!ended)
      signal.throwIfAborted()
      try {
        if (sequence !== undefined) {
          requireValue(Number.isSafeInteger(sequence))
          if (sequences.has(sequence)) {
            requireValue(sequences.get(sequence) === delta)
            return
          }
          if (delta) sequences.set(sequence, delta)
        }
        partial.push(delta)
      } catch (error) {
        ended = true
        throw error
      }
    },
    finish(text) {
      requireValue(!ended)
      ended = true
      signal.throwIfAborted()
      // HTTP may have no deltas. Validate the entire result, including suffix,
      // before delivering anything not already seen on the socket.
      const actions = []
      let finalHeader
      const final = decoder(
        options,
        (action) => actions.push(action),
        (fields) => {
          finalHeader = fields
        },
      )
      final.push(text)
      final.end()
      if (options.header) confirmHeader(finalHeader)
      if (heldState)
        requireValue(actions.length === emitted.length + 1 && isDeepStrictEqual(actions.at(-1), heldState))
      if (!isDeepStrictEqual(actions.slice(0, emitted.length), emitted))
        throw Error('Terra 最终动作与已接收的动作不一致，已停止')
      for (const action of actions.slice(emitted.length)) deliver(action)
      return actions
    },
  }
}
