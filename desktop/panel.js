const $ = id => document.getElementById(id)
const {core:{invoke},webviewWindow:{getCurrentWebviewWindow}}=window.__TAURI__
const current=getCurrentWebviewWindow()
const send=action=>invoke('panel',{action})
const card=document.querySelector('section')
let received=false
const titles={boot:'开始聆听',ready:'开始聆听',starting:'正在准备…',saving:'正在保存…',
  speaking:'正在聆听',working:'正在操作',listening:'正在聆听',result:'正在聆听',paused:'已暂停'}
function present(s){
  document.body.classList.toggle('live',!!s.listening)
  document.body.classList.toggle('paused',s.phase==='paused')
  const title=(['working','speaking'].includes(s.phase)&&s.caption)||titles[s.phase]||s.text||'Terra'
  $('label').textContent=title
  $('status').title=[s.phase==='result'?'':s.text,'已记住 '+s.turns+' 轮',s.recording?'正在录音和录屏，按 Esc 暂停':'Ctrl+Alt+空格 切换聆听',s.notice].filter(Boolean).join('\n')
  $('flower').title=s.listening?'点击暂停 · Esc':'点击开始聆听，拖动可移动，右键打开菜单'
  $('flower').setAttribute('aria-label',s.listening?'暂停':'开始聆听')
  if(s.phase==='result' && s.text?.trim()) addReply(s.text.trim())
}

const reports=[]
const footer=card.querySelector('footer')
let index=0, folded=false
function renderReply() {
  const entry=reports[index]
  if(!entry) return
  card.hidden=false
  $('previous').hidden=$('next').hidden=reports.length===1
  $('previous').disabled=index===0
  $('next').disabled=index===reports.length-1
  $('heading').textContent=folded?entry.text:reports.length===1?'回复':'回复 '+(index+1)+' / '+reports.length
  $('fold').setAttribute('aria-expanded', String(!folded))
  $('fold').title=folded?'展开回复':'收起回复'
  $('fold').setAttribute('aria-label',$('fold').title)
  $('viewport').hidden=folded
  footer.hidden=true
  if(folded) return

  // Keep one wrapped text node. A page contains an integer number of lines,
  // including blank lines. No scrolling surface or character slicing.
  const body=$('reply')
  if(body.textContent!==entry.text) body.textContent=entry.text
  const line=parseFloat(getComputedStyle(body).lineHeight)
  const height=line*Math.max(1,Math.min(12,Math.floor((screen.availHeight-196)/line)))
  const count=Math.max(1,Math.ceil(body.offsetHeight/height))
  entry.page=Math.max(0,Math.min(entry.page,count-1))
  $('viewport').style.height=Math.min(body.offsetHeight,height)+'px'
  body.style.top=(-entry.page*height)+'px'
  footer.hidden=count===1
  $('counter').textContent=(entry.page+1)+' / '+count
  $('back').disabled=entry.page===0
  $('forward').disabled=entry.page===count-1
}
function addReply(text) {
  const browsing=!card.hidden&&!folded&&(index<reports.length-1||reports[index]?.page>0)
  reports.push({text,page:0})
  if(reports.length>20) { reports.shift(); index=Math.max(0,index-1) }
  if(!browsing) index=reports.length-1
  renderReply()
}
$('previous').onclick=()=>{index--; folded=false; renderReply()}
$('next').onclick=()=>{index++; folded=false; renderReply()}
$('back').onclick=()=>{reports[index].page--; renderReply()}
$('forward').onclick=()=>{reports[index].page++; renderReply()}
$('fold').onclick=()=>{folded=!folded; renderReply()}
$('close').onclick=()=>{card.hidden=true; folded=false}
await current.listen('replies',()=>{folded=false;renderReply()})
await current.listen('reset',()=>{
  reports.length=0
  folded=false
  index=0
  card.hidden=true
  $('reply').textContent=$('heading').textContent=''
  $('status').title=''
})
$('hide').onclick=()=>send('hide')
$('more').onclick=()=>send('menu')
$('status').onclick=()=>send('toggle')
document.addEventListener('contextmenu',e=>{e.preventDefault();send('menu')})
let origin,dragging=false
$('flower').onpointerdown=e=>{
  if(e.button!==0)return
  origin=[e.screenX,e.screenY]
  dragging=false
  $('flower').setPointerCapture(e.pointerId)
}
$('flower').onpointermove=e=>{
  if(origin && (e.buttons&1) && Math.hypot(e.screenX-origin[0],e.screenY-origin[1])>5){
    origin=null
    dragging=true
    current.startDragging()
  }
}
$('flower').onclick=()=>{origin=null;if(!dragging)send('toggle')}
new ResizeObserver(()=>{
  const rect=$('dock').getBoundingClientRect()
  invoke('panel',{action:'size',width:Math.ceil(rect.width)+2,height:Math.ceil(rect.height)+2})
}).observe($('dock'))
await current.listen('present',({payload})=>{received=true;present(payload)})
const initial=await invoke('current_presentation')
if(!received&&initial)present(initial)
