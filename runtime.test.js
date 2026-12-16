import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { run } from './loop.js'
import { readKey, validate } from './terra.js'
import { openScreen } from './screen.js'
import { readFile } from 'node:fs/promises'

const click = { op: 'click', x: 20, y: 30 }
const done = { op: 'done', evidence: 'visible' }
function setup() {
  const controller = new AbortController(),
    executed = [],
    log = []
  const screen = {
    width: 960,
    height: 540,
    capture: async () => Buffer.from('a'),
    execute: async (action) => executed.push(action),
  }
  const start = (decide, maxCalls = 3) =>
    run({
      goal: 'test',
      signal: controller.signal,
      screen,
      report: (e) => log.push(e),
      decide,
      maxCalls,
    })
  return { controller, executed, log, screen, start }
}

test('browser demos use only the dedicated OpenAI key even without any app configuration', async () => {
  const env = { OPENAI_API_KEY: 'unrelated', TERRA_VOLC_API_KEY: 'mock-speech' }
  assert.equal(await readKey({ ...env, TERRA_OPENAI_API_KEY: '  mock-model  ' }), 'mock-model')
  for (const value of [undefined, '   ', 42, 'private\nheader', 'bad key']) {
    await assert.rejects(readKey({ ...env, TERRA_OPENAI_API_KEY: value }), {
      message: '请为演示脚本设置有效的 TERRA_OPENAI_API_KEY',
    })
  }
})

test('rejects the whole batch for invalid or out of viewport operations', () => {
  for (const a of [
    null,
    { op: 'shell' },
    { ...click, y: 540 },
    { ...click, x: -1 },
    { ...click, x: 0.4 },
    { op: 'press', key: 'Meta+Q' },
    done,
    { op: 'type', text: '' },
  ]) {
    assert.equal(validate([click, a], 960, 540), false)
  }
})
test('stale response discarded even when a transient change reverses', async () => {
  const { screen, executed, log, start } = setup()
  let n = 0,
    calls = 0
  screen.capture = async () => Buffer.from(++n === 2 ? 'b' : 'a')
  await start(async () => {
    if (++calls > 1) return { actions: [done] }
    await sleep(260)
    return { actions: [click] }
  })
  assert.equal(
    log.some((e) => e.event === 'stale'),
    true,
  )
  assert.deepEqual(executed, [])
})
test('stop cancels a late response', async () => {
  const { controller, start, executed } = setup()
  await assert.rejects(
    start(async () => {
      controller.abort()
      return { actions: [click] }
    }),
    { name: 'AbortError' },
  )
  assert.deepEqual(executed, [])
})
test('stop during a batch drops the remaining actions', async () => {
  const { controller, screen, start, executed } = setup()
  screen.execute = async (a) => {
    executed.push(a)
    controller.abort()
  }
  await assert.rejects(
    start(async () => ({ actions: [click, click] })),
    { name: 'AbortError' },
  )
  assert.deepEqual(executed, [click])
})
test('invalid output followed by valid output recovers', async () => {
  let tries = 0
  const { executed, start } = setup()
  const result = await start(async () => ({ actions: ++tries === 1 ? [click, { op: 'bad' }] : [done] }))
  assert.equal(result.op, 'done')
  assert.deepEqual(executed, [])
})
test('errors and retries bounded', async () => {
  let calls = 0
  const { start } = setup()
  await assert.rejects(
    start(async () => {
      calls++
      return { actions: [] }
    }),
  )
  assert.equal(calls, 2)
})
test('Esc works from the target, control bar stays outside screenshots', async (t) => {
  let stops = 0,
    goal
  const screen = await openScreen({
    headless: true,
    html: await readFile(new URL('demo.html', import.meta.url), 'utf8'),
    command: (g) => (goal = g),
    cancel: () => stops++,
  })
  t.after(() => screen.browser.close())
  const before = await screen.capture()
  const input = screen.page.locator('input')
  await input.fill('test goal')
  await input.press('Enter')
  await sleep(80)
  assert.equal(goal, 'test goal')
  assert.ok(before.equals(await screen.capture()))
  await screen.target.locator('textarea').press('Escape')
  await sleep(80)
  assert.equal(stops, 1)
  await screen.show('test', true)
  await screen.page.getByRole('button', { name: '停止' }).click()
  await sleep(80)
  assert.equal(stops, 2)
  await input.focus()
  await assert.rejects(screen.execute({ op: 'type', text: 'X' }, new AbortController().signal))
  assert.equal(await input.inputValue(), 'test goal')
})
test('pixel coordinates match pointer landing, including repeat clicks', async (t) => {
  const screen = await openScreen({
    headless: !process.env.TEST_HEADED,
    html: '<div style="height:500px" onclick="window.count=(window.count||0)+1">Test</div>',
    command: () => {},
    cancel: () => {},
  })
  t.after(() => screen.browser.close())
  await screen.capture()
  for (const [x, y] of [
    [134, 163],
    [808, 460],
    [808, 460],
  ]) {
    await screen.execute({ op: 'click', x, y }, new AbortController().signal)
    assert.deepEqual(await screen.target.evaluate(() => window.lastPointer), [x, y])
  }
  assert.equal(await screen.target.evaluate(() => window.count), 3)
})
