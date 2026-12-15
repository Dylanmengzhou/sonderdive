const MAX_STROKES = 48
const MAX_ACTIONS = 48
const MAX_SEGMENTS = 256
const arity = { M: 2, L: 2, C: 6, Q: 4, Z: 0 }

function check(ok, reason) {
  if (!ok) throw new Error(reason)
}

function fields(value, keys) {
  check(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length === keys.length &&
      keys.every((k) => Object.hasOwn(value, k)),
    '字段应为 ' + keys.join(', '),
  )
}

function label(value) {
  check(
    typeof value === 'string' && value.length <= 96 && value.trim() && value.trim() !== '*',
    '无效的笔画或部件名',
  )
  return value.trim()
}

function color(value) {
  check(
    typeof value === 'string' &&
      value.length === 7 &&
      value[0] === '#' &&
      [...value.slice(1)].every((c) => '0123456789abcdefABCDEF'.includes(c)),
    '颜色应为 #RRGGBB',
  )
  return value.toUpperCase()
}

function width(value) {
  check(Number.isFinite(value) && value >= 0.5 && value <= 100, '笔宽应在 0.5 到 100 之间')
  return value
}

// Keep coordinates in decimal notation when serializing even after a rotation.
function coordinate(n) {
  check(Number.isFinite(n) && Math.abs(n) <= 4000, '路径坐标超出范围')
  return Math.round(n * 1e5) / 1e5
}

function parsePath(d) {
  check(typeof d === 'string' && d.length <= 24000, '无效或过长的路径')
  let i = 0
  function space() {
    while (i < d.length && ' \n\r\t'.includes(d[i])) i++
  }
  function number(first) {
    const previous = i
    space()
    if (!first && d[i] === ',') {
      i++
      space()
    }
    check(first || i > previous || d[i] === '-' || d[i] === '+', '缺少坐标分隔符')
    const start = i
    if (d[i] === '-' || d[i] === '+') i++
    while (d[i] >= '0' && d[i] <= '9') i++
    if (d[i] === '.') {
      i++
      while (d[i] >= '0' && d[i] <= '9') i++
    }
    check(i > start, '缺少路径坐标')
    return coordinate(Number(d.slice(start, i)))
  }

  const path = []
  space()
  check(d[i] === 'M', '路径须以 M 开始')
  while (i < d.length) {
    const cmd = d[i++]
    check(Object.hasOwn(arity, cmd) && (!path.length || cmd !== 'M'), '仅支持单条显式 M/L/C/Q/Z 路径')
    check(path.length <= MAX_SEGMENTS || cmd === 'Z', '路径段过多')
    const segment = [cmd]
    for (let k = 0; k < arity[cmd]; k++) segment.push(number(k === 0))
    path.push(segment)
    space()
    if (cmd === 'Z') check(i === d.length, 'Z 只能用于路径末尾')
  }
  check(path.length > 1 && path[1][0] !== 'Z', '路径缺少绘制命令')
  return path
}

// Solve the derivative on each axis. Control points alone give the wrong
// pivot for curves, e.g. a quadratic arch reaches only half its handle height.
function extent(path, axis) {
  let a = path[0][axis],
    min = a,
    max = a
  function include(n) {
    min = Math.min(min, n)
    max = Math.max(max, n)
  }
  for (const segment of path) {
    const cmd = segment[0]
    if (cmd === 'Z') break
    const end = segment[segment.length - 3 + axis]
    include(end)
    const b = segment[axis],
      c = segment[axis + 2]
    if (cmd === 'Q') {
      const t = (a - b) / (a - 2 * b + end)
      if (t > 0 && t < 1) include((1 - t) ** 2 * a + 2 * (1 - t) * t * b + t ** 2 * end)
    } else if (cmd === 'C') {
      const A = end - 3 * c + 3 * b - a,
        B = 2 * (c - 2 * b + a),
        C = b - a
      const root = Math.sqrt(B * B - 4 * A * C)
      const roots = Math.abs(A) < 1e-9 ? [-C / B] : [(-B + root) / (2 * A), (-B - root) / (2 * A)]
      for (const t of roots) {
        if (!(t > 0 && t < 1)) continue
        const u = 1 - t
        include(u ** 3 * a + 3 * u * u * t * b + 3 * u * t * t * c + t ** 3 * end)
      }
    }
    a = end
  }
  return [min, max]
}

function bounds(path) {
  const [left, right] = extent(path, 1),
    [top, bottom] = extent(path, 2)
  check(left >= -100 && right <= 1100 && top >= -80 && bottom <= 880, '路径超出画布余量')
  return { left, right, top, bottom }
}

function readStroke(stroke) {
  fields(stroke, ['id', 'part', 'd', 'color', 'width'])
  const path = parsePath(stroke.d)
  return {
    id: label(stroke.id),
    part: label(stroke.part),
    color: color(stroke.color),
    width: width(stroke.width),
    path,
    bounds: bounds(path),
  }
}

function readStrokes(strokes) {
  check(Array.isArray(strokes) && strokes.length <= MAX_STROKES, '最多允许 48 笔')
  const result = Array.from(strokes, readStroke)
  check(new Set(result.map((s) => s.id)).size === result.length, '笔画 id 重复')
  return result
}

function transform(selected, action) {
  const boxes = selected.map((s) => s.bounds)
  const cx = (Math.min(...boxes.map((b) => b.left)) + Math.max(...boxes.map((b) => b.right))) / 2
  const cy = (Math.min(...boxes.map((b) => b.top)) + Math.max(...boxes.map((b) => b.bottom))) / 2
  let dx = 0,
    dy = 0,
    cos = 1,
    sin = 0
  if (action.op === 'move') {
    fields(action, ['op', 'target', 'x', 'y'])
    check(Number.isFinite(action.x) && Number.isFinite(action.y), '无效的移动距离')
    dx = action.x
    dy = action.y
  } else if (action.op === 'rotate') {
    fields(action, ['op', 'target', 'angle'])
    check(Number.isFinite(action.angle), '无效的旋转角度')
    const radians = ((action.angle % 360) * Math.PI) / 180
    cos = Math.cos(radians)
    sin = Math.sin(radians)
  } else {
    fields(action, ['op', 'target', 'factor'])
    check(Number.isFinite(action.factor) && action.factor > 0 && action.factor <= 200, '无效的缩放倍数')
    cos = action.factor
  }
  for (const stroke of selected) {
    for (const segment of stroke.path) {
      for (let i = 1; i < segment.length; i += 2) {
        const x = segment[i] - cx,
          y = segment[i + 1] - cy
        segment[i] = coordinate(cx + dx + cos * x - sin * y)
        segment[i + 1] = coordinate(cy + dy + sin * x + cos * y)
      }
    }
    stroke.bounds = bounds(stroke.path)
  }
}

function apply(strokes, action) {
  if (action?.op === 'add') {
    fields(action, ['op', 'stroke'])
    const stroke = readStroke(action.stroke)
    check(strokes.length < MAX_STROKES, '最多允许 48 笔')
    check(!strokes.some((s) => s.id === stroke.id), '笔画 id 重复')
    strokes.push(stroke)
    return strokes
  }
  const target = action?.target === '*' ? '*' : label(action?.target)
  const selected = strokes.filter((s) => target === '*' || s.part === target || s.id === target)
  check(selected.length, '没有匹配的笔画或部件')
  check(selected.length === 1 || !selected.some((s) => s.id === target), '目标同时匹配笔画和部件')
  switch (action.op) {
    case 'color': {
      fields(action, ['op', 'target', 'color'])
      const value = color(action.color)
      for (const s of selected) s.color = value
      break
    }
    case 'width':
      fields(action, ['op', 'target', 'factor'])
      check(Number.isFinite(action.factor), '无效的笔宽倍数')
      for (const s of selected) s.width = width(s.width * action.factor)
      break
    case 'move':
    case 'rotate':
    case 'scale':
      transform(selected, action)
      break
    case 'remove':
    case 'replace': {
      const replace = action.op === 'replace'
      fields(action, replace ? ['op', 'target', 'strokes'] : ['op', 'target'])
      const survivors = strokes.filter((s) => !selected.includes(s))
      if (!replace) return survivors
      const next = readStrokes(action.strokes)
      check(next.length + survivors.length <= MAX_STROKES, '最多允许 48 笔')
      check(!next.some((n) => survivors.some((s) => s.id === n.id)), '笔画 id 重复')
      // Preserve the first replaced stroke's position in the drawing order.
      survivors.splice(strokes.indexOf(selected[0]), 0, ...next)
      return survivors
    }
    default:
      throw new Error('不支持的编辑操作')
  }
  return strokes
}

export function validateDocument(doc) {
  return editDocument(doc, [])
}

export function editDocument(doc, actions) {
  fields(doc, ['title', 'strokes'])
  check(typeof doc.title === 'string' && doc.title.length <= 256, '无效的标题')
  check(Array.isArray(actions) && actions.length <= MAX_ACTIONS, '每批最多允许 48 个编辑动作')
  // All mutations are confined to the private parsed geometry of this batch.
  let strokes = readStrokes(doc.strokes)
  for (const action of actions) strokes = apply(strokes, action)
  return {
    title: doc.title.trim(),
    strokes: strokes.map(({ path, id, part, color, width }) => ({
      id,
      part,
      color,
      width,
      d: path.map((segment) => segment.join(' ')).join(' '),
    })),
  }
}
