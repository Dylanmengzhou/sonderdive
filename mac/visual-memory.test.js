import test from 'node:test'
import assert from 'node:assert/strict'
import jpeg from 'jpeg-js'
import { VisualMemory } from './visual-memory.js'
import { ComputerLoop } from './computer.js'
import { setTimeout as sleep } from 'node:timers/promises'

function panel(position, clock = 0, pid = 10) {
  const width = 224,
    height = 144
  const data = Buffer.alloc(width * height * 4, 255)
  function box(x, y, w, h) {
    for (let j = 0; j < h; j++)
      for (let i = 0; i < w; i++) data.writeUInt32BE(255, ((j + y) * width + x + i) * 4)
  }
  box(position, 68, 9, 24)
  box(190 + clock, 4, 3, 6)
  return {
    pid,
    width,
    height,
    displayID: 1,
    app: 'Control',
    jpeg: jpeg.encode({ width, height, data }, 95).data.toString('base64'),
  }
}
const drag = {
  op: 'drag',
  points: [
    [38, 80],
    [70, 80],
    [104, 80],
  ],
}
const key = { op: 'key', key: 'left' }

test('local reversals despite changing background keep the selected checkpoint and adjust pace', () => {
  const m = new VisualMemory()
  m.observe(panel(34), [], 1)
  const b = m.observe(panel(100, 2), [drag], 2)
  assert.equal(b.progress, true)
  assert.ok(b.feedback.pathCoverage < 0.6)
  assert.ok(m.pace > 1)
  assert.equal(m.assess({ better: 'current', evidence: '位置更接近目标' }), 2)
  const c = m.observe(panel(34, 4), [key], 3)
  assert.equal(c.feedback.returnedTo, 1)
  assert.equal(c.progress, false)
  assert.ok(c.feedback.needsChange)
  const evidence = m.evidence()
  assert.ok(evidence.reference.jpeg && evidence.detail.jpeg)
  assert.notEqual(evidence.reference.jpeg, evidence.detail.jpeg)
  assert.ok(evidence.reference.box.width < 224)
  assert.equal(m.assess({ better: 'reference' }), 2)
  m.observe(panel(100, 6), [drag], 4)
  m.observe(panel(34, 8), [key], 5)
  assert.ok(m.repeatsInput(drag))
  assert.equal(m.repeatsInput({ op: 'click', x: 100, y: 73 }), false)
  m.observe(panel(34, 10, 200), [key], 6)
  assert.equal(m.evidence(), undefined)
  assert.equal(m.pace, 1)
  assert.equal(m.repeatsInput(drag), false)
})

test('a planner that relabels an identical failed gesture gets feedback and can recover by changing method', async (t) => {
  const same = panel(34)
  const target = panel(104)
  const actions = [],
    events = []
  const c = new ComputerLoop({
    pace: 0,
    settle: 0,
    retry: 0,
    brain: {
      plan(q) {
        q.onAssessment?.({
          alignment: 'consistent',
          approach: 'change',
          better: 'current',
          evidence: '根据控件位置判断',
        })
        if (actions.some((a) => a.op === 'click')) return { action: { op: 'done', text: '已定位' } }
        if (q.history.some((e) => e.error)) return { action: { op: 'click', x: 104, y: 68 } }
        return { action: drag }
      },
    },
    bridge: {
      async ask(op, request) {
        if (op === 'computerFrame') return actions.some((a) => a.op === 'click') ? target : same
        actions.push(request.action)
        return { ok: true }
      },
    },
    trace: (e) => events.push(e),
  })
  t.after(() => c.cancel('test_end'))
  c.begin(1)
  c.final('移动控件')
  const until = performance.now() + 2500
  while (c.current && performance.now() < until) await sleep(5)
  assert.equal(events.at(-1).state, 'done')
  assert.ok(events.some((e) => e.event === 'retry_decision'))
  assert.deepEqual(
    actions.map((a) => a.op),
    ['drag', 'drag', 'click'],
  )
})
