import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const width = 960,
  height = 540
export async function openScreen({ headless, html, command, cancel }) {
  const browser = await chromium.launch({ headless, args: ['--force-device-scale-factor=1'] })
  try {
    const page = await browser.newPage({
      viewport: { width, height: 656 },
      deviceScaleFactor: 1,
      acceptDownloads: false,
      serviceWorkers: 'block',
    })
    page.setDefaultTimeout(3500)
    await page.route('**/*', (route) => route.abort())
    await page.exposeBinding('command', ({ frame }, goal) => {
      if (frame === page.mainFrame() && typeof goal === 'string' && goal.length <= 600 && goal.trim())
        command(goal)
    })
    await page.exposeBinding('cancelRun', cancel)
    await page.setContent(await readFile(new URL('desk.html', import.meta.url), 'utf8'))
    const iframe = page.locator('iframe')
    const policy = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`
    await iframe.evaluate(
      (el, source) =>
        new Promise((resolve) => {
          el.onload = () => resolve(true)
          el.srcdoc = '<!doctype html>' + source
        }),
      policy + html,
    )
    const target = page.frames()[1]
    await target.evaluate(() => {
      document.addEventListener(
        'keydown',
        (e) => {
          if (e.key === 'Escape') window.cancelRun()
        },
        true,
      )
      document.addEventListener(
        'mousemove',
        (e) => {
          if (e.isTrusted) window.lastPointer = [e.clientX, e.clientY]
        },
        true,
      )
      document.addEventListener('mouseleave', () => {
        window.lastPointer = null
      })
    })
    async function position(x, y, signal) {
      await page.mouse.move(x, y)
      const point = await target.evaluate(() => window.lastPointer)
      signal.throwIfAborted()
      if (!point || point[0] !== x || point[1] !== y) throw Error('窗口坐标不匹配，已停止')
    }
    await page.locator('input').focus()
    const clip = { x: 0, y: 0, width, height }
    return {
      browser,
      page,
      target,
      width,
      height,
      show: (message, busy) => page.evaluate((args) => window.show(...args), [message, busy]),
      capture: () => page.screenshot({ clip, type: 'jpeg', quality: 87, scale: 'css', caret: 'hide' }),
      async execute(a, signal) {
        if (a.op === 'press' || a.op === 'type') {
          const focused = await iframe.evaluate((el) => document.activeElement === el)
          if (!focused) throw Error('操作区失去焦点，已停止输入')
        }
        signal.throwIfAborted()
        switch (a.op) {
          case 'click':
            await position(a.x, a.y, signal)
            signal.throwIfAborted()
            return page.mouse.click(a.x, a.y)
          case 'type':
            return page.keyboard.insertText(a.text)
          case 'press':
            return page.keyboard.press(a.key)
          case 'scroll':
            await position(width / 2, height / 2, signal)
            signal.throwIfAborted()
            return page.mouse.wheel(0, a.dy)
          default:
            throw Error('不支持的动作')
        }
      },
    }
  } catch (e) {
    await browser.close()
    throw e
  }
}
