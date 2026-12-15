// Offline audiovisual controls. A/B share a.wav. A/C share a.jpg.
import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const directory = new URL('./.local/samples/', import.meta.url)
const file = (name) => fileURLToPath(new URL(name, directory))
await mkdir(directory, { recursive: true })

const courses = [
  {
    name: '摄影课', color: '#1d5eaf', paper: '#e1efff',
    icon: '<path d="M4 6h3l1.8-2.5h6.4L17 6h3a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z"/><circle cx="12" cy="13" r="4"/>',
  },
  {
    name: '音乐课', color: '#713db0', paper: '#f0e7ff',
    icon: '<path d="M9 17V6l11-3v12M9 10l11-3"/><ellipse cx="6" cy="17.5" rx="3" ry="2.5"/><ellipse cx="17" cy="15" rx="3" ry="2.5"/>',
  },
  {
    name: '绘画课', color: '#9a4b12', paper: '#fff0d7',
    icon: '<path d="M13 21a9 9 0 1 1 8-9c0 2-1.5 3.5-3.5 3.5H15a2 2 0 0 0-1.7 3c1 1.6.5 2.5-.3 2.5Z"/><g fill="currentColor" stroke="none"><circle cx="7" cy="12" r="1.4"/><circle cx="9" cy="8" r="1.4"/><circle cx="13" cy="7" r="1.4"/><circle cx="17" cy="10" r="1.4"/></g>',
  },
]
const slots = [
  { time: '09:00', spoken: '早上九点' },
  { time: '11:00', spoken: '上午十一点' },
  { time: '15:00', spoken: '下午三点' },
]
const a = [0, 1, 2]
const b = [1, 2, 0]

function card(id, index) {
  const c = courses[id]
  return `<li>
    <time>${slots[index].time}</time>
    <div style="color:${c.color};background:${c.paper}">
      <svg width="29" height="29" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${c.icon}</svg>
    </div>
    <strong>${c.name}</strong>
    <span>${index + 1} 号教室</span>
  </li>`
}

function screen(order) {
  return `<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0 }
    body { background:#f1f4f8; color:#152338; font:16px -apple-system, "PingFang SC", sans-serif }
    header { height:40px; border-bottom:1px solid #dee4ed; display:grid; place-items:center;
      font-size:14px; font-weight:500; color:#51647a; position:relative; background:#fafbfd }
    header:before { content:""; position:absolute; left:17px; width:11px; height:11px; border-radius:50%;
       background:#fb6865; box-shadow:18px 0 #f6be4f, 36px 0 #4dc67c }
    main { padding:0 22px }
    h1 { height:74px; display:flex; align-items:center; justify-content:space-between; font-size:27px; letter-spacing:.5px }
    small { font-size:17px; font-weight:500; color:#53657c }
    ul { display:grid; gap:11px }
    li { display:flex; align-items:center; height:81px; background:white; border-radius:14px; padding:0 21px;
         border:1px solid #e1e7ef; box-shadow:0 2px 3px #132d5407 }
    time { width:118px; font:600 30px -apple-system,sans-serif; font-variant-numeric:tabular-nums }
    div { height:48px; width:48px; display:grid; place-items:center; border-radius:13px }
    strong { margin-left:17px; font-size:29px; font-weight:600 }
    span { margin-left:auto; font-size:18px; color:#52647a }
  </style>
  <header>周末课堂</header>
  <main><h1>今日课表<small>6 月 20 日　周六</small></h1><ul>${order.map(card).join('')}</ul></main></html>`
}

function entry(order, index) {
  return {
    question: `请告诉我，${slots[index].spoken}的课程叫什么名字？`,
    expected: courses[order[index]].name,
  }
}
const meta = { a: entry(a, 0), b: entry(b, 0), c: entry(a, 2) }
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 560, height: 400 }, offline: true })
  for (const [name, order] of Object.entries({ a, b })) {
    await page.setContent(screen(order))
    await page.screenshot({ path: file(name + '.jpg'), type: 'jpeg', quality: 96 })
  }
} finally {
  await browser.close()
}
for (const name of ['a', 'c']) {
  execFileSync('/usr/bin/say', [
    '-v', 'Tingting', '-r', '155', '--file-format=WAVE', '--data-format=LEI16@16000', '-o',
    file(name + '.wav'), meta[name].question,
  ])
}
await writeFile(file('meta.json'), JSON.stringify(meta, null, 2) + '\n')
console.log(meta)
