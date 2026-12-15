import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import assert from 'node:assert/strict'
import { openScreen } from './screen.js'
import { run } from './loop.js'
import { decide, readKey, model } from './terra.js'

const { values: opts } = parseArgs({
  options: { smoke: { type: 'boolean' }, file: { type: 'string' }, show: { type: 'boolean' } },
})
if (opts.smoke && opts.file) throw Error('--smoke 仅测试内置示例')
const html = await readFile(opts.file || new URL('demo.html', import.meta.url), 'utf8')
const key = await readKey()
let active,
  tail = Promise.resolve()
function cancel() {
  if (active) console.log(JSON.stringify({ event: 'cancel' }))
  active?.abort()
  active = undefined
  show('已停止。可输入新目标。', false)
}
function show(text, busy) {
  screen.show(text, busy).catch(() => {})
}
function command(goal) {
  if (active) console.log(JSON.stringify({ event: 'replace' }))
  active?.abort()
  const controller = (active = new AbortController())
  const { signal } = controller
  show('正在获取最新画面…', true)
  const report = (event) => {
    console.log(JSON.stringify(event))
    if (!signal.aborted && event.event === 'observe') show('第 ' + event.turn + ' 轮 · 正在看屏…', true)
    if (!signal.aborted && event.event === 'executed')
      show('第 ' + event.turn + ' 轮 · ' + event.op, true)
  }
  tail = tail.then(async () => {
    if (signal.aborted) return
    try {
      const result = await run({ goal, signal, screen, report, decide: (req) => decide(key, req) })
      if (signal.aborted) return
      if (result.op === 'done') show('模型确认 · ' + result.evidence, false)
      else show('未完成 · ' + result.reason, false)
      return result
    } catch (e) {
      if (signal.aborted) return
      console.error(e.message)
      show('停止 · ' + e.message, false)
      if (opts.smoke) throw e
    } finally {
      if (active === controller) active = undefined
    }
  })
  return tail
}
const screen = await openScreen({ headless: opts.smoke && !opts.show, html, command, cancel })
screen.browser.on('disconnected', () => active?.abort())
screen.page.once('close', () => {
  active?.abort()
  screen.browser.close().catch(() => {})
})
process.once('SIGINT', () => {
  active?.abort()
  screen.browser.close().catch(() => {})
})
console.log(model + ' · 上传操作区画面、目标和最近动作 · 单次目标最多 8 次 API 请求')
if (opts.smoke) {
  try {
    const input = screen.page.locator('input')
    await input.fill('创建一张蓝色便笺，标题填「散步」，正文填「下午四点去公园」，然后保存。')
    await input.press('Enter')
    await screen.page.waitForFunction(() => !document.querySelector('button[type=button]').disabled)
    const result = await tail
    assert.deepEqual(await screen.target.evaluate(() => window.saved), {
      title: '散步',
      body: '下午四点去公园',
      color: '蓝色',
    })
    assert.equal(result?.op, 'done')
    console.log('PASS · 真实保存状态与目标相符')
  } finally {
    await screen.browser.close()
  }
}
