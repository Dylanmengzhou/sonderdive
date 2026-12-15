import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { Studio } from './studio.js'
import { gallery } from './plan.js'
const fake = () => {
  const lines = [],
    events = []
  const surface = {
    check: async () => {},
    stroke: async (s) => lines.push(s),
    verify: async () => ({ count: lines.length, ink: lines.length * 4 }),
    rewind: async (n) => {
      lines.length = n
    },
  }
  let decide
  const studio = new Studio({
    brain: { plan: async (params) => ({ action: await decide(params) }) },
    surface,
    trace: (e) => events.push(e),
    show() {},
  })
  const finish = (text) => studio.finish(text, new AbortController().signal)
  return {
    studio,
    lines,
    events,
    finish,
    set: (fn) => {
      decide = fn
    },
  }
}
const draw = { op: 'draw', title: gallery[0].title, changes: [] }
test('repeated prefixes produce absolute edits, one undo revision, and verified visible ink before final', async () => {
  const { studio, lines, events, finish, set } = fake()
  set(() => draw)
  studio.begin(1)
  studio.partial({ text: 'draw a picture' })
  await sleep(130)
  assert.ok(events.some((e) => e.event === 'pen_visible' && e.beforeFinal))
  await finish('draw a picture now')
  assert.deepEqual(lines, gallery[0].strokes)
  set(() => ({ op: 'edit', changes: [{ op: 'move', target: '*', x: 20, y: 0 }] }))
  studio.begin(2)
  studio.partial({ text: 'move it right' })
  await sleep(120)
  const before = structuredClone(lines)
  await finish('move it right please')
  assert.deepEqual(before, lines)
  set(() => ({ op: 'undo', changes: [] }))
  studio.begin(3)
  await finish('undo')
  assert.deepEqual(lines, gallery[0].strokes)
})
test('late predictions, cancelled and preview speech do not place marks', async () => {
  const { studio, lines, events, set } = fake()
  const pending = Promise.withResolvers()
  set(() => pending.promise)
  studio.begin(1)
  studio.partial({ text: 'not certain', speculative: true })
  studio.partial({ text: 'tail output', flushing: true })
  await sleep(130)
  assert.equal(events.length, 1)
  studio.partial({ text: 'real speech' })
  await sleep(110)
  studio.cancel('manual')
  pending.resolve(draw)
  await sleep(5)
  assert.equal(lines.length, 0)
})
test('draw and correct color within a single sentence, with no stale strokes', async () => {
  const { studio, lines, finish, set } = fake()
  const target = gallery[0].strokes[1].part
  set(({ goal }) => ({
    ...draw,
    changes: [{ op: 'color', target, color: goal.endsWith('blue') ? '#0000FF' : '#FF0000' }],
  }))
  studio.begin(1)
  studio.partial({ text: 'paint red' })
  await sleep(120)
  assert.equal(lines[1].color, '#FF0000')
  await finish('paint red actually blue')
  assert.equal(lines[1].color, '#0000FF')
  assert.equal(lines.length, gallery[0].strokes.length)
})

test('compound paths lift the pen between separate contours', async () => {
  const { studio, lines, set, finish } = fake()
  set(() => ({
    op: 'draw',
    title: 'two marks',
    changes: [
      {
        op: 'add',
        stroke: {
          id: 'outline',
          part: 'marks',
          width: 3,
          color: '#225566',
          d: 'M 20 30 L 100 200 Z M 400 500 L 410 510',
        },
      },
    ],
  }))
  studio.begin(1)
  await finish('two marks')
  assert.deepEqual(
    lines.map((s) => s.d),
    ['M 20 30 L 100 200 Z', 'M 400 500 L 410 510'],
  )
})
