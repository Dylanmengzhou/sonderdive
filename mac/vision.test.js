import test from 'node:test'
import assert from 'node:assert/strict'
import jpeg from 'jpeg-js'
import { analyzeFrame, compareFrames, cropFrame, pathEvidence } from './vision.js'

function frame(boxes = [], quality = 92, width = 160, height = 112) {
  const data = Buffer.alloc(width * height * 4, 255)
  for (const [x, y, w, h, color = [22, 22, 22]] of boxes) {
    for (let row = y; row < y + h; row++)
      for (let col = x; col < x + w; col++) data.set(color, (row * width + col) * 4)
  }
  return { width, height, jpeg: jpeg.encode({ data, width, height }, quality).data.toString('base64') }
}

const blank = analyzeFrame(frame())

test('viewport changes outside the requested patch cannot mask a return to an earlier state', () => {
  const patch = { x: 40, y: 32, width: 94, height: 55 }
  const first = analyzeFrame(
    frame([
      [9, 1, 4, 5],
      [51, 44, 42, 20],
    ]),
  )
  const second = analyzeFrame(
    frame([
      [113, 3, 6, 4],
      [51, 44, 42, 20],
    ]),
  )
  assert.equal(compareFrames(first, second).same, false)
  assert.deepEqual(compareFrames(first, second, patch), {
    same: true,
    difference: 0,
    changedPixels: 0,
    pixels: patch.width * patch.height,
  })
  const moved = analyzeFrame(
    frame([
      [113, 3, 6, 4],
      [53, 44, 42, 20],
    ]),
  )
  const diff = compareFrames(first, moved, patch)
  assert.equal(diff.same, false)
  assert.equal(diff.changedPixels / diff.pixels, diff.difference)
  assert.ok(diff.box.x <= 51 && diff.box.x + diff.box.width >= 95)
  assert.ok(diff.box.y >= patch.y && diff.box.y + diff.box.height <= patch.y + patch.height)
})

test('JPEG re-encoding and small fluctuations leave a stable region unchanged', () => {
  const a = frame([
    [9, 11, 67, 2],
    [120, 14, 9, 80],
    [51, 61, 53, 41, [25, 145, 224]],
  ])
  const original = analyzeFrame(a)
  const other = jpeg.encode(jpeg.decode(Buffer.from(a.jpeg, 'base64')), 82)
  const decoded = analyzeFrame({ ...a, jpeg: other.data.toString('base64') })
  assert.equal(compareFrames(original, decoded).same, true)
  const faded = analyzeFrame(frame([[0, 0, 160, 112, [249, 250, 249]]]))
  assert.equal(compareFrames(blank, faded).same, true)
  const speck = analyzeFrame(frame([[44, 42, 3, 3]]))
  assert.equal(compareFrames(blank, speck).same, false)
  assert.deepEqual(JSON.parse(JSON.stringify(speck)), { width: 160, height: 112 })
})

test('a change in color is visible even if the two colors have similar luminance', () => {
  const red = analyzeFrame(frame([[80, 36, 26, 28, [255, 0, 0]]]))
  const green = analyzeFrame(frame([[80, 36, 26, 28, [0, 130, 0]]]))
  const diff = compareFrames(red, green, { x: 82, y: 38, width: 21, height: 22 })
  assert.equal(diff.difference, 1)
  assert.deepEqual(diff.box, { x: 82, y: 38, width: 21, height: 22 })
})

test('crop and compare clip fractional and off-screen areas in the original pixel grid', () => {
  const changed = analyzeFrame(frame([[0, 100, 5, 12]]))
  const partial = { x: -4.3, y: 100.1, width: 9.2, height: 24 }
  const diff = compareFrames(blank, changed, partial)
  assert.equal(diff.pixels, 60)
  assert.deepEqual(diff.box, { x: 0, y: 100, width: 5, height: 12 })
  const crop = jpeg.decode(Buffer.from(cropFrame(changed, partial), 'base64'))
  assert.equal(crop.width, 5)
  assert.equal(crop.height, 12)
  assert.ok(crop.data[0] < 50)
})

test('path coverage detects missing middle samples regardless of control point density', () => {
  const broken = analyzeFrame(
    frame([
      [4, 21, 28, 2],
      [96, 21, 28, 2],
      [149, 38, 2, 31],
    ]),
  )
  const short = [
    [150, 38],
    [150, 68],
  ]
  const sparse = [
    [5, 22],
    [123, 22],
  ]
  const dense = Array.from({ length: 119 }, (_, i) => [5 + i, 22])
  const result = pathEvidence(blank, broken, [sparse, dense, short])
  assert.deepEqual(result.paths[0], result.paths[1])
  assert.ok(result.paths[0].coverage > 0.4 && result.paths[0].coverage < 0.6)
  assert.equal(result.paths[2].coverage, 1)
  assert.equal(result.coverage, result.hits / result.samples)
  assert.equal(
    result.samples,
    result.paths.reduce((n, p) => n + p.samples, 0),
  )
  assert.equal(pathEvidence(broken, broken, [sparse]).coverage, 0)
})

test('path evidence stays local at screen edges and when the pointer remains still', () => {
  const edge = analyzeFrame(frame([[0, 0, 2, 112]]))
  const results = pathEvidence(blank, edge, [
    [
      [0, 0],
      [0, 111],
    ],
    [
      [159, 0],
      [159, 111],
    ],
    [
      [1, 1],
      [1, 1],
    ],
  ])
  assert.deepEqual(
    results.paths.map((p) => p.coverage),
    [1, 0, 1],
  )
})

test('missing, malformed or incompatible observations are unknown rather than evidence of progress', () => {
  const valid = frame()
  const other = analyzeFrame(frame([], 92, 50, 60))
  for (const f of [
    null,
    {},
    { ...valid, width: 10 },
    { ...valid, jpeg: 'broken' },
    { ...valid, height: 0 },
  ])
    assert.equal(analyzeFrame(f), null)
  assert.equal(compareFrames(other, blank), null)
  assert.equal(compareFrames(null, blank), null)
  assert.equal(cropFrame(null), null)
  for (const region of [
    { x: 200, y: 60, width: 22, height: 8 },
    { x: 0, y: 0, width: -1, height: 5 },
    { x: NaN, y: 1, width: 1, height: 1 },
  ]) {
    assert.equal(cropFrame(blank, region), null)
    assert.equal(compareFrames(blank, blank, region), null)
  }
  for (const paths of [
    null,
    [],
    [[]],
    [
      [
        [1, 1],
        [2, Infinity],
      ],
    ],
    [
      [
        [1, 1],
        [2, -1],
      ],
    ],
  ])
    assert.equal(pathEvidence(blank, blank, paths), null)
  assert.equal(
    pathEvidence(blank, other, [
      [
        [1, 1],
        [2, 2],
      ],
    ]),
    null,
  )
})
