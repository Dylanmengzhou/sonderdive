import { modelScreen } from './models.js'

const $ = id => document.getElementById(id)
const { core: { invoke }, webviewWindow: { getCurrentWebviewWindow } } = window.__TAURI__
const current = getCurrentWebviewWindow()
const dialog = document.querySelector('dialog')

function ask(title, explanation, confirm, cancel = '取消') {
  if (dialog.open) return Promise.resolve(false)
  $('question').textContent = title
  $('explanation').textContent = explanation
  $('keep').textContent = cancel
  $('confirm').textContent = confirm
  $('confirm').hidden = !confirm
  dialog.returnValue = ''
  dialog.showModal()
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true })
  })
}

function permissionScreen() {
  let windows=false
  const rows = [...document.querySelectorAll('[data-pane]')]
  const info = message => ask('授权遇到问题？', message, '', '知道了')
  const send = name => invoke('permission', { name }).catch(info)
  for (const row of rows) row.onclick = () => send(row.dataset.pane)
  $('refresh').onclick = () => {
    $('refresh').querySelector('svg').animate([{ transform: 'rotate(0)' }, { transform: 'rotate(360deg)' }], 350)
    send('refresh')
  }
  $('later').onclick = () => invoke('dismiss')
  $('help').onclick = () => info('在「隐私与安全性」中找到 Terra 并打开开关。列表里没有 Terra 时，可点击「＋」添加应用。麦克风需要先在这里点一次「去设置」。\n\n如果更新后开关已开却仍未生效，请退出并重新打开 Terra。仍无效时，可在对应设置中移除旧条目，再添加当前版本。')
  return {
    present(data) {
      if (data.windows && !windows) {
        windows=true
        document.querySelector('.access p').textContent='选择允许 Terra 使用的功能，再次点击可撤销。'
        const details=[
          ['麦克风','听取指令，语音和屏幕录像保存在本机'],
          ['屏幕录制','截图或识别文字会发给你配置的模型'],
          ['键鼠控制','按语音指令执行操作，按 Esc 暂停']
        ]
        rows.forEach((row,i)=>{
          const label=row.querySelector('span')
          label.firstChild.textContent=details[i][0]
          label.querySelector('small').textContent=details[i][1]
        })
        $('help').onclick=()=>info('麦克风不可用时，请在 Windows 设置的「隐私和安全性 → 麦克风」中允许桌面应用访问麦克风。录屏和键鼠控制由 Terra 在此处单独征得同意。监听期间按 Esc 可暂停。')
      }
      if (data.error) info(data.error)
      let count = 0
      for (const row of rows) {
        const granted = data[row.dataset.flag] === true
        count += Number(granted)
        const status = row.querySelector('strong')
        status.textContent = granted ? '✓ 已允许' : windows ? '允许' : '去设置  ↗'
        status.classList.toggle('allowed', granted)
      }
      if(windows) $('later').textContent=count===3?'完成':'稍后设置'
      $('counter').textContent = '已开启  ' + count + ' / 3'
      Array.from($('progress').children).forEach((el, i) => el.classList.toggle('on', i < count))
    },
    close: () => invoke('dismiss'),
    clear() {}
  }
}

function downloadScreen() {
  const button = $('transfer')
  const close = () => invoke('dismiss')
  $('leave').onclick = close
  let running = false
  let pausing = false
  button.onclick = async () => {
    button.disabled = true
    pausing = running
    if (pausing) button.textContent = '正在暂停…'
    try {
      await invoke('download', {action: running ? 'pause' : 'start'})
    } catch (error) {
      $('download-note').textContent = String(error)
      button.textContent = running ? '暂停' : '重试'
      button.disabled = pausing = false
    }
  }
  const size = n => n < 1e6 ? Math.ceil(n / 1000) + ' KB'
    : n < 1e9 ? (n / 1e6).toFixed(1) + ' MB' : (n / 1e9).toFixed(2) + ' GB'
  return {
    present({phase, message, bytes, total, repairs = [], paused}) {
      const repairing = repairs.length > 0
      if (repairing) {
        $('downloads').querySelector('h1').textContent = paused ? '本机模型不完整，已暂停' : '需要修复本机模型'
        $('downloads').querySelector('.intro p').textContent = paused
          ? '只补齐缺失或损坏的模型，完成后请手动恢复聆听。' : '完整的模型会保留，无需重新下载。'
        const list = $('downloads').querySelector('.weights')
        if (!list.dataset.repair) {
          list.dataset.repair = 'true'
          list.replaceChildren(...repairs.map(([name, count]) => {
            const row = document.createElement('div')
            const amount = document.createElement('span')
            amount.textContent = count ? size(count) : '待校验'
            row.append(name, amount)
            return row
          }))
        }
      }
      running = phase === 'running'
      if (!running) pausing = false
      const remaining = repairs.reduce((n, [, count]) => n + count, 0)
      $('download-bar').hidden = repairing && phase === 'idle'
      $('download-bar').max = repairing ? Math.max(1, remaining) : total
      $('download-bar').value = repairing ? Math.max(0, remaining - (total - bytes)) : bytes
      $('amount').textContent = repairing
        ? phase === 'idle' ? (remaining ? '待下载 ' + size(remaining) : '') : total > bytes ? '剩余 ' + size(total - bytes) : ''
        : bytes ? size(bytes) + ' / ' + size(total) : size(total)
      $('download-note').classList.toggle('error', phase === 'failed')
      $('download-note').textContent = message || (phase === 'paused' ? '已暂停，下载进度已保留'
        : repairing ? '修复前会再次检查本机文件' : bytes ? '已保留上次进度，继续时会校验文件' : '可随时暂停或退出，下次继续下载')
      $('leave').textContent = running ? '退出并保留进度' : '退出'
      button.disabled = pausing
      button.textContent = pausing ? '正在暂停…' : running ? '暂停' : phase === 'failed' ? '重试'
        : repairing ? '修复模型' : bytes === total ? '校验模型' : bytes || phase === 'paused' ? '继续下载' : '开始下载'
    },
    close, clear() {}
  }
}

function updateScreen() {
  const auto = $('automatic')
  const button = $('update-check')
  const download = $('update-download')
  function render({current, platform, automatic, checking, checked, available, message}) {
    $('version').textContent = 'Terra ' + current + ' · ' + platform
    auto.checked = automatic
    auto.disabled = false
    button.disabled = checking
    button.textContent = checking ? '正在检查…' : '检查更新'
    download.hidden = !available || checking
    button.classList.toggle('primary', download.hidden)
    $('update-state').textContent = checking ? '正在检查更新…' :
      available ? '发现新版本 ' + available : message
    $('update-note').textContent = checking ? '正在连接 GitHub Releases' : available ? message :
      checked ? '上次检查 ' + new Date(checked * 1000).toLocaleString('zh-CN', {
        month:'long',day:'numeric',hour:'2-digit',minute:'2-digit'
      }) + ' · GitHub Releases' : '更新来源为 GitHub Releases'
  }
  async function run(action) {
    try {
      await invoke('update_action',{action})
    } catch(error) {
      if (action==='enable'||action==='disable') auto.checked=!auto.checked
      $('update-note').textContent=String(error)
      auto.disabled=button.disabled=false
    }
  }
  button.onclick=()=>run('check')
  download.onclick=()=>run('download')
  auto.onchange=()=>run(auto.checked?'enable':'disable')
  return {present:()=>run('status'),render,close:()=>invoke('dismiss'),clear(){}}
}

const screen = current.label === 'updates' ? updateScreen()
  : current.label === 'downloads' ? downloadScreen()
  : current.label === 'models' ? modelScreen(invoke, ask) : permissionScreen()
$(current.label).hidden = false
function requestClose() {
  if (dialog.open) dialog.close()
  else screen.close()
}
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.isComposing && !dialog.open) {
    event.preventDefault()
    requestClose()
  }
})
// Do not intercept browser editing, paste or IME events. The native Edit menu
// sends commands to the first responder (including password fields).
if (current.label === 'updates') {
  await current.listen('update-status', ({payload}) => screen.render(payload))
}
await current.listen('clear', () => {
  if (dialog.open) dialog.close()
  screen.clear()
})
await current.listen('request-close', requestClose)
let received = false
await current.listen('present', ({ payload }) => {
  received = true
  screen.present(payload)
})
const initial = await invoke('current_presentation')
if (!received && initial) screen.present(initial)
