// Exercise embedded pages against disposable data. No host keys, devices or network.
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import { join } from 'node:path'

const browser = await chromium.launch()
const errors = []
async function view(label, colorScheme='dark') {
  const viewport = {updates:{width:438,height:304}, panel:{width:148,height:102},models:{width:800,height:562}, permissions:{width:784,height:464}, downloads:{width:520,height:364}}
  const page = await browser.newPage({colorScheme,viewport:viewport[label]})
  page.setDefaultTimeout(4000)
  page.on('pageerror', error => { errors.push(String(error)); console.error(error) })
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.host !== 'terra.test') return route.abort()
    return route.fulfill({path:join('desktop',url.pathname)})
  })
  await page.addInitScript(label => {
    const listeners = {}
    const fixture = {label,listen(event,callback){listeners[event]=callback}}
    const entry = {id:'A',name:'gpt-6.2-sol',model:'gpt-6.2-sol',api:'openai',baseURL:'https://api.openai.com/v1',
      selectedLevel:'B',hasKey:true,usesOCR:false,levels:[{id:'B',label:'low',value:'low'}]}
    const library = {entries:[entry],active:'A',cloudSpeech:true,hasSpeechKey:true}
    window.actions=[]
    window.panelEvent=event=>listeners[event]()
    const update={current:'2.0.3',platform:'Windows x64',automatic:true,checking:false,
      checked:1797470000,available:null,message:'仓库尚未发布任何版本'}
    window.patchUpdates=patch=>listeners['update-status']({payload:Object.assign(update,patch)})
    const transfer = {phase:'idle',bytes:0,total:6917009350,message:''}
    window.updateTransfer = patch => listeners.present({payload:Object.assign(transfer,patch)})
    window.__TAURI__ = {
      webviewWindow:{getCurrentWebviewWindow:()=>fixture},
      core:{async invoke(cmd, args) {
        if (cmd === 'update_action') {
          window.actions.push(args.action)
          if (args.action==='disable'||args.action==='enable') update.automatic=args.action==='enable'
          return window.patchUpdates({checking:args.action==='check'})
        }
        if (cmd === 'panel') return window.actions.push(args.action)
        if (cmd === 'current_presentation' && label==='panel') return {phase:'ready',turns:0}
        if (cmd === 'current_presentation') return label==='downloads'?transfer:{reload:true,ax:true,screen:false,mic:false}
        if (cmd === 'download') {
          window.actions.push(args.action)
          return window.updateTransfer({phase:args.action==='pause'?'paused':'running',message:''})
        }
        if (cmd === 'dismiss') return listeners.clear()
        if (cmd === 'permission') return window.actions.push(args.name)
        const r = args.request
        window.actions.push(r.op)
        if (r.op==='save') {
          const i = library.entries.findIndex(e => e.id === r.entry.id)
          library.entries[i===-1?library.entries.length:i] = structuredClone(r.entry)
          if (r.activate) library.active = r.entry.id
        }
        if (r.op==='remove') library.entries = library.entries.filter(e=>e.id!==r.id)
        if (r.op==='speech') library.cloudSpeech=r.cloud
        return structuredClone(library)
      }}
    }
  },label)
  await page.goto('https://terra.test/'+(label==='panel'?'panel':'index')+'.html')
  const selector={updates:'#update-check:enabled',panel:'#flower',models:'#entries .selected',permissions:'#counter',downloads:'#amount'}[label]
  await page.waitForSelector(selector)
  if(process.env.TERRA_PREVIEW) await page.screenshot({path:join(process.env.TERRA_PREVIEW,label+'-'+colorScheme+'.png')})
  return page
}
try {
  const panel=await view('panel')
  await panel.click('#flower')
  await panel.click('#status',{button:'right'})
  await panel.evaluate(()=>window.updateTransfer({phase:'working',listening:true,recording:true,turns:2}))
  assert.equal(await panel.innerText('#label'),'正在操作')
  await panel.setViewportSize({width:420,height:470})
  await panel.evaluate(()=>window.updateTransfer({phase:'speaking',caption:'很长的转写'.repeat(50)}))
  assert(await panel.evaluate(()=>document.querySelector('#label').getBoundingClientRect().right <
    document.querySelector('i').getBoundingClientRect().left))
  await panel.evaluate(()=>window.updateTransfer({phase:'listening',caption:''}))
  assert(await panel.locator('#label').evaluate(e=>e.scrollWidth<=e.clientWidth))
  await panel.evaluate(()=>window.updateTransfer({phase:'result',text:'<测试回复>',turns:3}))
  assert.equal(await panel.innerText('#reply'),'<测试回复>')
  const text=Array.from({length:26},(_,i)=>(i+1)+'. 项目进展 · 截图和开发文档已整理完毕。').join('\n')
  await panel.evaluate(text=>window.updateTransfer({phase:'result',text,turns:4}),text)
  assert.equal(await panel.innerText('#counter'),'1 / 3')
  assert(await panel.locator('#dock').evaluate(e=>e.offsetHeight+2<=470&&e.offsetWidth+2<=420))
  assert(await panel.locator('#viewport').evaluate(e=>getComputedStyle(e).overflow==='clip'))
  await panel.click('#forward')
  for (const phase of ['speaking','working','paused','starting','listening']) {
    await panel.evaluate(phase=>window.updateTransfer({phase,listening:phase!=='paused'}),phase)
    assert(await panel.isVisible('#reply'))
    assert.equal(await panel.innerText('#counter'),'2 / 3')
  }
  if(process.env.TERRA_PREVIEW) await panel.screenshot({path:join(process.env.TERRA_PREVIEW,'report.png')})
  await panel.click('#fold')
  assert(await panel.isHidden('#reply'))
  await panel.click('#fold')
  await panel.evaluate(()=>window.updateTransfer({phase:'result',text:'后续回复',turns:5}))
  assert.equal(await panel.innerText('#counter'),'2 / 3')
  await panel.click('#next')
  assert.equal(await panel.innerText('#reply'),'后续回复')
  await panel.click('#previous')
  assert.equal(await panel.innerText('#counter'),'2 / 3')
  await panel.click('#forward')
  assert(await panel.isDisabled('#forward'))
  assert.equal(await panel.textContent('#reply'),text)
  await panel.click('#close')
  assert(await panel.isHidden('#reply'))
  await panel.evaluate(()=>window.panelEvent('replies'))
  assert.equal(await panel.innerText('#counter'),'3 / 3')
  await panel.evaluate(()=>{window.panelEvent('reset');window.panelEvent('replies')})
  assert(await panel.isHidden('#reply'))
  assert.equal(await panel.textContent('#reply'),'')
  await panel.click('#hide')
  assert.deepEqual(await panel.evaluate(()=>window.actions.filter(x=>x!=='size')),['toggle','menu','hide'])
  await panel.close()
  const windows=await view('permissions')
  await windows.evaluate(()=>window.updateTransfer({windows:true,mic:true,ax:false,screen:false}))
  assert.equal(await windows.innerText('[data-flag=screen] strong'),'允许')
  assert.match(await windows.innerText('[data-flag=ax]'),/键鼠控制/)
  await windows.click('[data-flag=screen]')
  assert.deepEqual(await windows.evaluate(()=>window.actions),['Privacy_ScreenCapture'])
  await windows.close()
  for (const scheme of ['dark','light']) {
    const u=await view('updates',scheme)
    assert(await u.locator('#updates').evaluate(e=>e.scrollHeight<=e.clientHeight && e.scrollWidth<=e.clientWidth))
    assert.match(await u.innerText('#version'),/Terra 2.0.3/)
    assert(await u.isHidden('#update-download'))
    await u.click('#automatic')
    assert(!await u.isChecked('#automatic'))
    await u.click('#update-check')
    assert(await u.isDisabled('#update-check'))
    await u.evaluate(()=>window.patchUpdates({checking:false,message:'无法连接 GitHub，请检查网络后重试'}))
    assert.match(await u.innerText('#update-state'),/无法连接/)
    await u.click('#update-check')
    await u.evaluate(()=>window.patchUpdates({checking:false,available:'2.0.4',message:'下载后退出 Terra，覆盖安装即可保留模型和设置'}))
    assert.match(await u.innerText('#update-state'),/2.0.4/)
    if(process.env.TERRA_PREVIEW) await u.screenshot({path:join(process.env.TERRA_PREVIEW,'available-'+scheme+'.png')})
    await u.click('#update-download')
    assert.deepEqual(await u.evaluate(()=>window.actions),['status','disable','check','check','download'])
    await u.close()
    const d = await view('downloads',scheme)
    assert.equal(await d.innerText('#transfer'),'开始下载')
    assert.equal(await d.innerText('#amount'),'6.92 GB')
    assert(await d.locator('#downloads').evaluate(e=>e.scrollHeight<=e.clientHeight&&e.scrollWidth<=e.clientWidth))
    await d.click('#transfer')
    await d.evaluate(()=>window.updateTransfer({bytes:1200000000,message:'MiniCPM 主模型'}))
    assert.equal(await d.innerText('#amount'),'1.20 GB / 6.92 GB')
    assert.equal(await d.innerText('#transfer'),'暂停')
    await d.click('#transfer')
    assert.equal(await d.innerText('#transfer'),'继续下载')
    await d.click('#transfer')
    await d.evaluate(()=>window.updateTransfer({phase:'failed',message:'无法连接下载站点，请检查网络'}))
    assert.equal(await d.innerText('#transfer'),'重试')
    assert.equal(await d.innerText('#download-note.error'),'无法连接下载站点，请检查网络')
    await d.click('#transfer')
    assert.deepEqual(await d.evaluate(()=>window.actions),['start','pause','start','start'])
    await d.evaluate(()=>window.updateTransfer({phase:'idle',paused:true,repairs:[['语音检测',643854]],bytes:6916365496,message:''}))
    assert.match(await d.innerText('#downloads h1'), /已暂停/)
    assert.match(await d.innerText('.weights'), /语音检测/)
    assert.equal(await d.innerText('#amount'),'待下载 644 KB')
    assert.equal(await d.innerText('#transfer'),'修复模型')
    assert(await d.locator('#downloads').evaluate(e=>e.scrollHeight<=e.clientHeight&&e.scrollWidth<=e.clientWidth))
    await d.close()
  }
  const p=await view('models')
  assert.equal(await p.inputValue('#model'),'gpt-6.2-sol')
  assert.equal(await p.isDisabled('#save'),true)
  assert.equal(await p.inputValue('#effort'),'B')
  assert(await p.isHidden('#alias'))
  assert(await p.isHidden('#editor'))
  await p.click('#rename')
  await p.fill('#name','临时别名')
  await p.fill('#secret','fixture-new-key')
  await p.fill('#baseURL','https://other.invalid/v1')
  assert.equal(await p.inputValue('#secret'),'')
  assert(await p.isVisible('#endpoint-change'))
  await p.click('#add')
  await p.click('#keep')
  assert.equal(await p.inputValue('#baseURL'),'https://other.invalid/v1')
  await p.click('#add')
  await p.click('#confirm')
  await p.waitForFunction(()=>document.querySelector('#heading').textContent==='添加模型')
  await p.selectOption('#api','openai')
  assert.equal(await p.inputValue('#baseURL'),'https://api.openai.com/v1')
  await p.fill('#baseURL','https://other.invalid/v1')
  await p.click('#official')
  assert.equal(await p.inputValue('#baseURL'),'https://api.openai.com/v1')
  await p.fill('#name','<display>')
  await p.fill('#model','demo')
  await p.fill('#secret','fixture-only')
  await p.click('#ocr')
  await p.selectOption('#effort','add')
  assert(await p.isVisible('#editor'))
  await p.fill('[aria-label="档位接口值"]','high')
  await p.selectOption('#effort','')
  await p.click('#only-save')
  await p.waitForSelector('#saved')
  assert.equal(await p.inputValue('#secret'),'')
  assert.equal(await p.innerText('#save'),'启用模型')
  assert.equal(await p.locator('#entries .selected span').evaluate(e=>e.firstChild.textContent),'<display>')
  await p.click('#save')
  await p.waitForSelector('#save:disabled',{state:'attached'})
  assert.equal(await p.inputValue('#effort'),'')
  await p.click('#delete')
  await p.click('#confirm')
  await p.waitForSelector('#entries > :only-child')
  await p.click('#speech-link')
  assert(await p.isVisible('#secret'))
  await p.fill('#secret','synthetic-token')
  await p.click('[data-cloud=false]')
  assert.equal(await p.inputValue('#secret'),'')
  await p.click('#save')
  await p.waitForSelector('#saved')
  assert.equal(await p.innerText('#provider'),'本机识别')
  await p.click('#cancel')
  assert.equal(await p.inputValue('#secret'),'')
  const lite=await view('models','light')
  await lite.setViewportSize({width:480,height:620})
  assert(await lite.evaluate(()=>document.body.scrollWidth<=480))
  const a=await view('permissions')
  assert.match(await a.innerText('#counter'),/1 \/ 3/)
  await a.click('#refresh')
  await a.click('[data-flag=mic]')
  assert.deepEqual(await a.evaluate(()=>window.actions),['refresh','Privacy_Microphone'])
  await a.click('#help')
  assert(await a.isVisible('dialog'))
  assert.deepEqual(errors,[])
  console.log('Replies, updates, downloads, desktop settings, endpoint isolation, speech and permissions passed')
} finally {await browser.close()}
