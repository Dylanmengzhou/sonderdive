import { chromium } from 'playwright'
import { setTimeout as sleep } from 'node:timers/promises'

// Runs on a new, isolated Kleki document. Use the site's actual brush, size
// slider, colour dialog and undo history. Never paste images or paint an overlay.
function connectSurface() {
  const canvas = [...document.querySelectorAll('canvas')].find(
    (c) => c.clientWidth > 400 && c.clientHeight > 300,
  )
  const undo = document.querySelector('.toolspace-row-button[title="撤销"]')
  const colorButton = document.querySelector('[title="手动输入颜色"]')
  const size = [...document.querySelectorAll('.slider-wrapper')].find((e) => e.innerText.startsWith('大小'))
  const ensure = (v, msg) => {
    if (!v) throw Error(msg)
  }
  ensure(canvas && undo && colorButton && size, '无法验证 Kleki 画笔和历史记录')
  const ctx = canvas.getContext('2d')
  const initial = canvas.getBoundingClientRect()
  const scale = Math.min(initial.width / 1000, initial.height / 800) * 0.94
  const view = { width: initial.width, height: initial.height }
  const offsetX = initial.left + (initial.width - 1000 * scale) / 2,
    offsetY = initial.top + (initial.height - 800 * scale) / 2
  const frame = () => new Promise((r) => requestAnimationFrame(r))
  const guard = { manual: false }
  for (const event of ['pointerdown', 'wheel', 'keydown', 'paste', 'drop']) {
    window.addEventListener(
      event,
      (e) => {
        if (!e.isTrusted) return
        // Terra's microphone toggle and Esc cannot change our drawing. Ignore
        // standalone modifiers, which arrive before the shortcut's Space key.
        if (
          e.type === 'keydown' &&
          (['Control', 'Alt', 'Shift', 'Meta', 'Escape'].includes(e.key) ||
            (e.code === 'Space' && e.ctrlKey && e.altKey))
        )
          return
        guard.manual = true
      },
      true,
    )
  }
  function check() {
    const box = canvas.getBoundingClientRect()
    ensure(!guard.manual, '你已手动接管画布，保留现有作品。请新开画布继续语音绘制')
    ensure(
      location.origin === 'https://kleki.com' &&
        canvas.isConnected &&
        box.width === initial.width &&
        box.height === initial.height &&
        box.x === initial.x &&
        box.y === initial.y,
      'Kleki 窗口大小或页面有变化，已停笔',
    )
    ensure(document.visibilityState === 'visible', 'Kleki 已转到后台')
  }
  function stamp() {
    const bytes = ctx.getImageData(0, 0, canvas.width, canvas.height).data
    let sum = 2166136261,
      ink = 0
    for (let i = 0; i < bytes.length; i += 4) {
      const color = (bytes[i] << 16) + (bytes[i + 1] << 8) + bytes[i + 2]
      if (color !== 16777215) ink++
      sum = Math.imul(sum ^ color, 16777619)
    }
    return { sum: sum >>> 0, ink }
  }
  const base = stamp()
  ensure(
    base.ink === 0 && undo.classList.contains('toolspace-row-button-disabled'),
    '只在全新空白 Kleki 画布上启动画笔',
  )
  const fire = (node, type, x, y, buttons) =>
    node.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        clientX: x,
        clientY: y,
        button: 0,
        buttons,
        pointerId: 1,
        isPrimary: true,
        pointerType: 'mouse',
        pressure: buttons ? 0.5 : 0,
      }),
    )
  let lastColor,
    lastWidth,
    count = 0
  function style(color, width) {
    if (lastColor !== color) {
      colorButton.click()
      const field = document.querySelector('input[name=manual-color-hex]')
      const close = document.querySelector('button.popup-x[title="关闭"]')
      ensure(field && close, '无法打开 Kleki 颜色选择器')
      try {
        field.value = color
        for (const type of ['input', 'change', 'keyup'])
          field.dispatchEvent(new Event(type, { bubbles: true }))
      } finally {
        close.click()
      }
      const rgb = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16)).join(', ')
      ensure(
        getComputedStyle(colorButton.parentElement).backgroundColor === 'rgb(' + rgb + ')',
        'Kleki 未确认颜色',
      )
      lastColor = color
    }
    const w = Math.min(190, Math.max(1, width * scale))
    if (lastWidth !== w) {
      const r = size.getBoundingClientRect()
      ensure(r.width > 1, '请保持画笔面板打开')
      // Invert the slider via its own visible readback, without assuming a fixed window size.
      let lo = 0,
        hi = 1
      for (let n = 0; n < 10; n++) {
        const k = (lo + hi) / 2,
          x = r.left + r.width * k,
          y = r.top + r.height / 2
        fire(size, 'pointerdown', x, y, 1)
        fire(size, 'pointerup', x, y, 0)
        const value = Number(size.innerText.split('\n').at(-1))
        ensure(Number.isFinite(value), '画笔大小不可读')
        if (Math.abs(value - w) < 0.25) break
        if (value > w) hi = k
        else lo = k
      }
      lastWidth = w
    }
  }
  const clamp = (v, max) => Math.max(1, Math.min(v, max - 1))
  async function stroke({ d, color, width }, duration) {
    check()
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('d', d)
    const len = path.getTotalLength()
    ensure(len > 0 && len < 50000, '路径长度无效')
    const n = Math.max(3, Math.min(960, Math.ceil((len * scale) / 3)))
    function point(i) {
      const p = path.getPointAtLength((i * len) / n)
      return [
        initial.x + clamp(offsetX - initial.x + p.x * scale, initial.width),
        initial.y + clamp(offsetY - initial.y + p.y * scale, initial.height),
      ]
    }
    style(color, width)
    let here = point(0)
    fire(canvas, 'pointermove', ...here, 0)
    fire(canvas, 'pointerdown', ...here, 1)
    const start = performance.now()
    let i = 0
    try {
      while (i < n) {
        check()
        const until = duration
          ? Math.min(n, Math.ceil((n * (performance.now() - start + 16)) / duration))
          : n
        while (i < until) {
          here = point(++i)
          fire(canvas, 'pointermove', ...here, 1)
        }
        if (i < n) await frame()
      }
    } finally {
      fire(canvas, 'pointerup', ...here, 0)
    }
    count++
    await frame()
    return count
  }
  async function rewind(to) {
    check()
    ensure(Number.isInteger(to) && to >= 0 && to <= count, '无效的笔画位置')
    while (count > to) {
      check()
      ensure(!undo.classList.contains('toolspace-row-button-disabled'), 'Kleki 撤销历史不足，已停笔')
      undo.click()
      count--
      await frame()
    }
    await frame()
    const actual = stamp()
    if (!to) ensure(actual.sum === base.sum, 'Kleki 画面没有恢复到原始白纸，已停笔')
    return actual
  }
  return {
    view,
    base,
    stroke,
    rewind,
    check,
    async verify() {
      check()
      await frame()
      await frame()
      return { ...stamp(), count }
    },
  }
}

export async function openSurface({ headless = false, onClose = () => {} } = {}) {
  const browser = await chromium.launch({
    headless,
    args: ['--window-size=1320,850', '--disable-background-timer-throttling'],
  })
  try {
    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: headless ? { width: 1320, height: 820 } : null,
    })
    const dev = await browser.newBrowserCDPSession()
    const { processInfo } = await dev.send('SystemInfo.getProcessInfo')
    const pid = processInfo.find((p) => p.type === 'browser')?.id
    await dev.detach()
    page.setDefaultTimeout(15000)
    await page.goto('https://kleki.com/?lang=zh-CN', { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.locator('[title="手动输入颜色"]').first().waitFor({ state: 'visible' })
    await page.waitForFunction(() =>
      [...document.querySelectorAll('canvas')].some(
        (c) =>
          c.width > 400 &&
          c.height > 300 &&
          c.getContext('2d')?.getImageData(100, 100, 1, 1).data[0] === 255,
      ),
    )
    await sleep(220)
    const tools = await page.evaluateHandle(connectSurface)
    let closed = false
    page.once('close', () => {
      closed = true
      onClose()
    })
    return {
      pid,
      page,
      browser,
      get closed() {
        return closed || page.isClosed()
      },
      async check() {
        return tools.evaluate((t) => t.check())
      },
      async stroke(s, duration = 0) {
        return tools.evaluate((t, [s, ms]) => t.stroke(s, ms), [s, duration])
      },
      async rewind(n) {
        return tools.evaluate((t, n) => t.rewind(n), n)
      },
      async verify() {
        return tools.evaluate((t) => t.verify())
      },
      async close() {
        await browser.close()
      },
    }
  } catch (e) {
    await browser.close()
    throw e
  }
}
