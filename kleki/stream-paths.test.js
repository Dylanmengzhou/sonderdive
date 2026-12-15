import test from 'node:test'
import assert from 'node:assert/strict'
import { collectStrokes } from './stream-paths.js'

const add = (id) => ({
  op: 'add',
  stroke: { id, part: '线', d: 'M 0 0 L 15 20', color: '#233441', width: 2.5 },
})
const a = add('a'),
  b = add('b')
const title = '🖋 "quoted" \\ ]}, {"op":"edit"}\t\n'
const draw = (...changes) => ({ op: 'draw', title, changes })
const encode = (action) => JSON.stringify({ action })
const prefix = encode(draw()).slice(0, -3)
function feed(...chunks) {
  const out = []
  const take = collectStrokes((action) => out.push(action))
  for (const chunk of chunks) take(chunk)
  return out
}

test('emits at the exact closing brace, once per complete add, without a final response', () => {
  const out = []
  const push = collectStrokes((action) => out.push(action))
  push(prefix + JSON.stringify(a).slice(0, -1))
  assert.deepEqual(out, [])
  push('}')
  assert.deepEqual(out, [draw(a)])
  push(',' + JSON.stringify(b))
  assert.deepEqual(out, [draw(a), draw(a, b)])
  push(']}}')
  push(encode(draw(a)))
  assert.equal(out.length, 2)
})

test('whole stream, every two-piece split and single code units agree, including escaped delimiters', () => {
  const text = JSON.stringify({ action: draw(a, b) }, null, 2)
  const expected = [draw(a), draw(a, b)]
  for (let i = 0; i <= text.length; i++) assert.deepEqual(feed(text.slice(0, i), text.slice(i)), expected)
  assert.deepEqual(feed(...text.split('')), expected)
})

test('decodes unicode escape sequences, exponent notation and reordered fields', () => {
  const other = {
    stroke: { width: 2.5, color: '#233441', d: 'M 0 0 L 15 20', part: '线', id: 'a' },
    op: 'add',
  }
  const text = encode({ title: '', op: 'draw', changes: [other] })
    .replace('action', 'act\\u0069on')
    .replace('线', '\\u7ebf')
    .replace('2.5', '25e-1')
  assert.deepEqual(feed(...text), [{ title: '', op: 'draw', changes: [a] }])
})

test('the first non-add ends streaming permanently even when later adds are valid', () => {
  const replace = { op: 'replace', target: '*', strokes: [a.stroke] }
  assert.deepEqual(feed(encode(draw(replace, a))), [])
  assert.deepEqual(feed(encode(draw(a, replace, b))), [draw(a)])
  assert.deepEqual(feed(encode(draw())), [])
  for (const op of ['edit', 'clear', 'wait', 'resume', 'stop', 'undo', 'redo', 'other'])
    assert.deepEqual(feed(encode({ ...draw(a), op })), [])
})

test('incomplete, duplicate, unrelated and malformed fields never synthesize a new action', () => {
  for (const bad of [
    null,
    10,
    [a],
    'garbage',
    '[]',
    '{}',
    '{"outer":' + encode(draw(a)) + '}',
    '{"action":{"changes":[' + JSON.stringify(a) + '],"title":"","op":"draw"}}',
    prefix.replace('"op":"draw"', '"op":"draw","op":"draw"'),
    prefix + JSON.stringify(a).replace('"color"', '"width":1,"color"'),
    prefix + JSON.stringify(a).replace('2.5', '1e999'),
    prefix + JSON.stringify(a).replace('2.5', '"2.5"'),
    prefix + JSON.stringify(a).replace('2.5', '2.'),
    prefix + JSON.stringify(a).replace('2.5', '2.5,"x":1'),
    prefix + JSON.stringify(a).replace('线', '\\q'),
    prefix + '{"op":"add","stroke":{"id":"x"}}',
    prefix + '{"op":"add","stroke":null}',
    prefix + '{"op":"add","stroke":{"__proto__":1}}',
    prefix + JSON.stringify(a).slice(0, -1),
  ])
    assert.deepEqual(feed(bad, encode(draw(b))), [])
})

test('bounded input and snapshots independent of callback mutation', () => {
  assert.deepEqual(feed(' '.repeat(131072), encode(draw(a))), [])
  assert.deepEqual(feed(' '.repeat(131073) + encode(draw(a))), [])
  assert.equal(feed(encode(draw(...Array.from({ length: 50 }, (_, i) => add(String(i)))))).length, 48)
  const out = []
  collectStrokes((value) => {
    if (!out.length) value.changes[0].stroke.id = 'mutated'
    out.push(value)
  })(encode(draw(a, b)))
  assert.deepEqual(out[1], draw(a, b))
})

test('consumer errors are not treated as malformed model output', () => {
  const failure = Error('consumer stopped')
  assert.throws(
    () =>
      collectStrokes(() => {
        throw failure
      })(encode(draw(a))),
    failure,
  )
})
