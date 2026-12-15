// Read the strict schema's prefix only. Each yield consumes one complete JSON
// token, so string contents cannot create a fake delimiter or a nested change.
const MAX_TEXT = 128 * 1024
const MAX_CHANGES = 48
const add = {
  op: 'add',
  stroke: { id: 'string', part: 'string', d: 'string', color: 'string', width: 'number' },
}

function requireToken(ok) {
  if (!ok) throw new SyntaxError('Unexpected drawing token')
}

function* fieldName() {
  const name = JSON.parse(yield)
  requireToken(typeof name === 'string' && (yield) === ':')
  return name
}

function* changeObject(fields) {
  requireToken((yield) === '{')
  const result = {}
  for (let i = 0; i < Object.keys(fields).length; i++) {
    if (i) requireToken((yield) === ',')
    const name = yield* fieldName()
    requireToken(Object.hasOwn(fields, name) && !Object.hasOwn(result, name))
    const type = fields[name]
    if (typeof type === 'object') result[name] = yield* changeObject(type)
    else {
      const value = JSON.parse(yield)
      if (type === 'add') requireToken(value === 'add')
      else if (type === 'number') requireToken(Number.isFinite(value))
      else requireToken(typeof value === 'string')
      result[name] = value
    }
  }
  requireToken((yield) === '}')
  return result
}

function* drawing() {
  requireToken((yield) === '{' && (yield* fieldName()) === 'action' && (yield) === '{')
  // Don't guess a title or operation when the array arrives before either.
  const header = {}
  for (let i = 0; i < 2; i++) {
    const name = yield* fieldName()
    requireToken((name === 'op' || name === 'title') && !Object.hasOwn(header, name))
    const value = JSON.parse(yield)
    requireToken(typeof value === 'string' && (name === 'title' || value === 'draw'))
    header[name] = value
    requireToken((yield) === ',')
  }
  requireToken((yield* fieldName()) === 'changes' && (yield) === '[')
  const changes = []
  while (changes.length < MAX_CHANGES) {
    changes.push(yield* changeObject(add))
    // Deliver at the closing brace, before a comma, closing bracket or next delta.
    // Geometry validation and all side effects belong to the caller.
    const separator = yield { ...header, changes: structuredClone(changes) }
    if (separator !== ',') return
  }
}

export function collectStrokes(onProgress) {
  const parser = drawing()
  parser.next()
  let stopped = false,
    size = 0,
    token = '',
    quoted = false,
    escaped = false
  function emit(raw) {
    let step
    try {
      step = parser.next(raw)
    } catch {
      stopped = true
      return
    }
    stopped = step.done
    if (step.value) onProgress(step.value)
  }
  return (delta) => {
    if (stopped) return
    if (typeof delta !== 'string' || delta.length > MAX_TEXT - size) {
      stopped = true
      return
    }
    size += delta.length
    for (const ch of delta) {
      if (stopped) break
      if (quoted) {
        token += ch
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') {
          quoted = false
          emit(token)
          token = ''
        }
      } else if (ch === '"') {
        if (token) {
          stopped = true
          return
        }
        quoted = true
        token = ch
      } else if (' \r\n\t{}[]:,'.includes(ch)) {
        if (token) {
          emit(token)
          token = ''
        }
        if (!stopped && '{}[]:,'.includes(ch)) emit(ch)
      } else token += ch
    }
  }
}
