import { isDeepStrictEqual } from 'node:util'

export const maxActions = 5
const limit = 32 * 1024
const invalid = () => Error('Terra 的动作流格式无效，已停止')
const requireValue = (ok) => {
  if (!ok) throw invalid()
}

// Only the root array of flat action objects is meaningful. One yield consumes
// one JSON token. A brace in dictated text never becomes a command boundary.
function* envelope() {
  requireValue((yield) === '{' && JSON.parse(yield) === 'actions' && (yield) === ':' && (yield) === '[')
  for (let i = 0; ; i++) {
    requireValue(i < maxActions && (yield) === '{')
    const action = {}
    while (true) {
      const key = JSON.parse(yield)
      requireValue(typeof key === 'string' && key !== '__proto__' && !Object.hasOwn(action, key))
      requireValue((yield) === ':')
      // JSON.parse rejects a lone opening brace or bracket, forbidding nested values.
      action[key] = JSON.parse(yield)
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

function decoder(validate, accept) {
  const parser = envelope()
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
      requireValue(validate(step.value))
      accept(step.value)
    }
  }
  return {
    push(delta) {
      requireValue(typeof delta === 'string' && delta.length <= limit - size)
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

export function actionStream({ validate, onAction, signal }) {
  const emitted = []
  const sequences = new Map()
  let ended = false
  function deliver(action) {
    signal.throwIfAborted()
    const index = emitted.length
    emitted.push(action)
    // Mutations by a consumer cannot invalidate the canonical prefix.
    onAction?.({ ...action }, index)
    signal.throwIfAborted()
  }
  const partial = decoder(validate, deliver)
  return {
    get count() {
      return emitted.length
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
      const final = decoder(validate, (action) => actions.push(action))
      final.push(text)
      final.end()
      if (!isDeepStrictEqual(actions.slice(0, emitted.length), emitted))
        throw Error('Terra 最终动作与已接收的动作不一致，已停止')
      for (const action of actions.slice(emitted.length)) deliver(action)
      return actions
    },
  }
}
