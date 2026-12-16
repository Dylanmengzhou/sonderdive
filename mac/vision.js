import jpeg from 'jpeg-js'

// Keep raw RGB private and tied to the lifetime of the observation. Serializing
// an observation into a diagnostic event should never serialize its pixel array.
const rgb = new WeakMap()

export function analyzeFrame(frame) {
  if (!frame || typeof frame.jpeg !== 'string') return null
  const { width, height } = frame
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) return null
  try {
    const image = jpeg.decode(Buffer.from(frame.jpeg, 'base64'), {
      formatAsRGBA: false,
      tolerantDecoding: false,
      maxResolutionInMP: Math.ceil((width * height) / 1e6),
      maxMemoryUsageInMB: 128,
    })
    if (image.width !== width || image.height !== height) return null
    const desc = Object.freeze({ width, height })
    rgb.set(desc, image.data)
    return desc
  } catch {
    return null
  }
}

function bounds(desc, region) {
  if (!rgb.has(desc)) return null
  if (region == null) return { x: 0, y: 0, width: desc.width, height: desc.height }
  const { x, y, width, height } = region
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null
  const left = Math.max(0, Math.floor(x))
  const top = Math.max(0, Math.floor(y))
  const right = Math.min(desc.width, Math.ceil(x + width))
  const bottom = Math.min(desc.height, Math.ceil(y + height))
  if (right <= left || bottom <= top) return null
  return { x: left, y: top, width: right - left, height: bottom - top }
}

function compatible(a, b) {
  return rgb.has(a) && rgb.has(b) && a.width === b.width && a.height === b.height
}

// JPEG ringing alternates in sign around a sharp edge. Require a coherent
// shift in a local 3×3 neighborhood for modest differences. Strong changes
// survive even if opposite edges of a moving, thin feature cancel out.
function changed(a, b, x, y, stride, area) {
  const i = y * stride + x * 3
  const peak = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]))
  if (peak < 16) return false
  if (peak >= 72) return true
  let r = 0,
    g = 0,
    blue = 0,
    n = 0
  const x0 = Math.max(area.x, x - 1) * 3,
    x1 = Math.min(area.x + area.width - 1, x + 1) * 3
  const y0 = Math.max(area.y, y - 1),
    y1 = Math.min(area.y + area.height - 1, y + 1)
  for (let row = y0 * stride; row <= y1 * stride; row += stride) {
    for (let j = row + x0; j <= row + x1; j += 3) {
      r += a[j] - b[j]
      g += a[j + 1] - b[j + 1]
      blue += a[j + 2] - b[j + 2]
      n++
    }
  }
  return Math.max(Math.abs(r), Math.abs(g), Math.abs(blue)) >= 16 * n
}

// The fraction and bounding box refer to significant pixels inside this ROI.
// Origins are always absolute display-image coordinates, including for crops.
export function compareFrames(before, after, region) {
  if (!compatible(before, after)) return null
  const area = bounds(before, region)
  if (!area) return null
  const a = rgb.get(before),
    b = rgb.get(after),
    stride = before.width * 3
  const { x: left, y: top, width, height } = area
  const pixels = width * height
  let minX = left + width,
    minY = top + height,
    maxX = -1,
    maxY = -1,
    changedPixels = 0
  for (let y = top; y < top + height; y++) {
    const start = y * stride + left * 3,
      end = start + width * 3
    // Most interaction frames differ on only a few rows.
    if (a.compare(b, start, end, start, end) === 0) continue
    for (let x = left; x < left + width; x++) {
      if (!changed(a, b, x, y, stride, area)) continue
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x)
      maxY = y
      changedPixels++
    }
  }
  const same = changedPixels < Math.min(pixels, 3)
  const result = { same, difference: changedPixels / pixels, changedPixels, pixels }
  if (!same) result.box = { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
  return result
}

export function cropFrame(desc, region) {
  const area = bounds(desc, region)
  if (!area) return null
  const { x, y, width, height } = area
  const a = rgb.get(desc),
    data = new Uint8Array(width * height * 4)
  let dest = 0
  for (let row = y; row < y + height; row++) {
    let i = (row * desc.width + x) * 3
    for (let col = 0; col < width; col++) {
      data[dest++] = a[i++]
      data[dest++] = a[i++]
      data[dest++] = a[i++]
      data[dest++] = 255
    }
  }
  return jpeg.encode({ width, height, data }, 92).data.toString('base64')
}

// A drag may move an object, resize a panel or change the viewport. Pixel
// coverage is evidence for the planner, never a universal success criterion.
export function pathEvidence(before, after, paths) {
  if (!compatible(before, after) || !Array.isArray(paths) || !paths.length) return null
  const area = bounds(before),
    a = rgb.get(before),
    b = rgb.get(after)
  const { width, height } = area
  const valid = (p) =>
    Array.isArray(p) &&
    p.length === 2 &&
    Number.isFinite(p[0]) &&
    Number.isFinite(p[1]) &&
    p[0] >= 0 &&
    p[0] < width &&
    p[1] >= 0 &&
    p[1] < height
  function near(px, py) {
    // Allow one pixel of rounding when screen and input resolutions differ.
    const cx = Math.round(px),
      cy = Math.round(py)
    for (let y = Math.max(0, cy - 1); y <= Math.min(height - 1, cy + 1); y++) {
      for (let x = Math.max(0, cx - 1); x <= Math.min(width - 1, cx + 1); x++) {
        if (changed(a, b, x, y, width * 3, area)) return true
      }
    }
    return false
  }
  const perPath = []
  let samples = 0,
    hits = 0
  for (const path of paths) {
    if (!Array.isArray(path) || path.length < 2 || !path.every(valid)) return null
    // Sample by arc length, so extra control points do not inflate coverage.
    const spacing = 2
    let n = 1,
      count = Number(near(...path[0])),
      next = spacing
    for (let i = 1; i < path.length; i++) {
      const [x, y] = path[i - 1]
      const dx = path[i][0] - x,
        dy = path[i][1] - y,
        length = Math.hypot(dx, dy)
      if (!length) continue
      while (next <= length) {
        const t = next / length
        if (near(x + dx * t, y + dy * t)) count++
        n++
        next += spacing
      }
      next -= length
    }
    if (next < spacing - 0.5) {
      if (near(...path.at(-1))) count++
      n++
    }
    perPath.push({ coverage: count / n, hits: count, samples: n })
    hits += count
    samples += n
  }
  return { coverage: hits / samples, hits, samples, paths: perPath }
}
