import { test } from 'node:test'
import assert from 'node:assert/strict'
import { editDocument, validateDocument } from './scene.js'

const stroke = (id, part, d) => ({ id, part, d, color: '#234ABC', width: 2 })
const doc = (...strokes) => ({ title: '几何练习', strokes })
const line = stroke('top', '框', 'M 20 30 L 80 30')
const bottom = stroke('base', '框', 'M 20 90 L 80 90')
const dot = stroke('a', '记号', 'M 50 60 L 51 60')
const sample = doc(line, dot, bottom)

test('normalization accepts one absolute SVG subpath and produces an independent, stable document', () => {
  const original = doc({ ...line, d: ' M-2.5,.2\tL5-2 Q 1,+3 5.0,8 C 1 2 3 4 5 6Z ', color: '#abcDEF' })
  const result = validateDocument(original)
  assert.deepEqual(
    result,
    doc({ ...line, d: 'M -2.5 0.2 L 5 -2 Q 1 3 5 8 C 1 2 3 4 5 6 Z', color: '#ABCDEF' }),
  )
  assert.deepEqual(validateDocument(result), result)
  assert.notEqual(result.strokes[0], original.strokes[0])
  assert.deepEqual(validateDocument(doc()), doc())
})

test('id, part and wildcard select precisely and later edits see earlier changes', () => {
  const original = structuredClone(sample)
  const result = editDocument(sample, [
    { op: 'color', target: '框', color: '#aabBCD' },
    { op: 'width', target: '*', factor: 2 },
    { op: 'move', target: 'base', x: -4.5, y: 7 },
    { op: 'width', target: 'base', factor: 0.5 },
  ])
  assert.deepEqual(
    result,
    doc(
      { ...line, color: '#AABBCD', width: 4 },
      { ...dot, width: 4 },
      { ...bottom, d: 'M 15.5 97 L 75.5 97', color: '#AABBCD' },
    ),
  )
  assert.deepEqual(original, sample)
})

test('a part shares one pivot for scale and clockwise rotation in screen coordinates', () => {
  const result = editDocument(sample, [
    { op: 'scale', target: '框', factor: 0.5 },
    { op: 'rotate', target: '框', angle: 90 },
  ])
  assert.deepEqual(result, doc({ ...line, d: 'M 65 45 L 65 75' }, dot, { ...bottom, d: 'M 35 45 L 35 75' }))
  assert.deepEqual(validateDocument(result), result)
})

test('curve pivots use actual extrema, and all handles transform with their paths', () => {
  const q = stroke('q', 'arch', 'M 0 0 Q 50 200 100 0 Z')
  const c = stroke('c', 'arc', 'M 0 0 C 0 200 100 200 100 0')
  const result = editDocument(doc(q, c), [
    { op: 'scale', target: 'q', factor: 0.5 },
    { op: 'rotate', target: 'c', angle: -180 },
  ])
  assert.equal(result.strokes[0].d, 'M 25 25 Q 50 125 75 25 Z')
  assert.equal(result.strokes[1].d, 'M 100 150 C 100 -50 0 -50 0 150')
})

test('replace keeps drawing order and allows reusing a replaced id, add and remove work on empty scenes', () => {
  const next = stroke('top', 'triangle', 'M 14 21 L 45 14 L 22 70 Z')
  const actions = [
    { op: 'replace', target: '框', strokes: [next] },
    { op: 'add', stroke: bottom },
  ]
  const edited = editDocument(sample, actions)
  assert.deepEqual(edited, doc(next, dot, bottom))
  assert.notEqual(edited.strokes[0], next)
  assert.notEqual(edited.strokes[2], bottom)
  assert.deepEqual(editDocument(edited, [{ op: 'remove', target: '*' }]), doc())
  assert.deepEqual(editDocument(doc(), [{ op: 'add', stroke: line }]), doc(line))
})

test('bad commands, extra subpaths, malformed coordinates and extreme paths are rejected', () => {
  for (const d of [
    '',
    'M 10 10',
    'M 0 0 Z',
    'm0 0 L1 1',
    'L1 1',
    'M1 1 l2 2',
    'M1 1 H5',
    'M0 0 M1 1 L2 2',
    'M0 0 L1 1 Z L2 2',
    'M0 0 1 1',
    'M0 0 Q1 2',
    'M0 0 C1 2 3 4 5',
    'M,0 0 L1 1',
    'M1,,2 L4 5',
    'M1 2 L4 5,',
    'M0 0 L. 2',
    'M1 2 LNaN 0',
    'M0 0 L1e3 1',
    'M1 1 L10000 10',
    'M1 1 L1 -81',
    'M1 1 Q50 2000 90 10',
    'M0 0 C0 -400 10 -400 20 0',
    'M0 0' + 'L1 1'.repeat(257),
  ])
    assert.throws(() => validateDocument(doc({ ...line, d })), undefined, d)
})

test('document, identifier, color and width validation is strict', () => {
  for (const bad of [
    null,
    {},
    { title: 3, strokes: [] },
    { title: '', strokes: null },
    doc(null),
    doc(line, line),
    doc({ ...line, part: '*' }),
    doc({ ...line, id: '  ' }),
    doc({ ...line, color: '#abc' }),
    doc({ ...line, color: '#11223G' }),
    doc({ ...line, width: '3' }),
    doc({ ...line, width: Infinity }),
    doc({ ...line, width: 0.49 }),
    doc({ ...line, width: 101 }),
  ])
    assert.throws(() => validateDocument(bad))
  for (const width of [0.5, 100])
    assert.equal(validateDocument(doc({ ...line, width })).strokes[0].width, width)
})

test('unknown, ambiguous and invalid operations throw without committing any earlier changes', () => {
  const original = structuredClone(sample)
  for (const invalid of [
    null,
    { op: 'draw', target: '*' },
    { op: 'remove', target: 'none' },
    { op: 'remove', target: '*', x: 5 },
    { op: 'color', target: '*', color: 'red' },
    { op: 'add', stroke: bottom },
    { op: 'replace', target: 'top', strokes: [dot] },
    { op: 'width', target: '*', factor: 100 },
    { op: 'width', target: '*', factor: '2' },
    { op: 'rotate', target: '*', angle: NaN },
    { op: 'move', target: '*', x: 0, y: Infinity },
    { op: 'move', target: '*', x: 1099, y: 2 },
    { op: 'scale', target: '*', factor: 0 },
    { op: 'scale', target: '*', factor: -1 },
  ]) {
    assert.throws(() => editDocument(sample, [{ op: 'move', target: '框', x: 5, y: 6 }, invalid]))
    assert.deepEqual(sample, original)
  }
  assert.throws(() => editDocument(doc(line, { ...dot, part: 'top' }), [{ op: 'remove', target: 'top' }]))
  assert.throws(() => editDocument(doc(), [{ op: 'remove', target: '*' }]))
})

test('limits hold throughout a batch even when a later action would restore the limit', () => {
  const full = doc(...Array.from({ length: 48 }, (_, i) => ({ ...line, id: String(i) })))
  assert.equal(validateDocument(full).strokes.length, 48)
  assert.throws(() => validateDocument(doc(...full.strokes, line)))
  assert.throws(() =>
    editDocument(full, [
      { op: 'add', stroke: line },
      { op: 'remove', target: 'top' },
    ]),
  )
  assert.throws(() => editDocument(full, [{ op: 'replace', target: '1', strokes: [line, dot] }]))
  assert.throws(() => editDocument(full, Array(49).fill({ op: 'width', target: '*', factor: 1 })))
})
