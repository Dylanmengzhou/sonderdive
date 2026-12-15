import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { wave, checkFrame, sample } from './media.js'

process.umask(0o077)
const port=19745, host='127.0.0.1:'+port, origin='http://'+host
const local=join(import.meta.dirname,'.local')
const panel=join(import.meta.dirname,'panel.html')
const wss=new WebSocketServer({noServer:true,maxPayload:750000,perMessageDeflate:false})
let worker, active, idle, loading, reason=''
const dispose=dir=>{try{rmSync(dir,{recursive:true,force:true})}catch{}}
function unload(){
  clearTimeout(idle);clearTimeout(loading)
  const previous=worker
  worker=null
  if(previous)previous.child.kill('SIGKILL')
}
function standby(){
  clearTimeout(idle)
  idle=setTimeout(unload,5*60*1000)
}
function notify(t,e){
  if(t.ws.readyState===1)t.ws.send(JSON.stringify(e))
}
function close(t,message=''){
  if(t!==active)return
  active=null
  clearTimeout(t.timer)
  if(message){
    notify(t,{event:'error',message})
    unload()
  }else standby()
  dispose(t.dir)
  t.ws.close()
}
function write(t,data){
  const line=JSON.stringify(data)+'\n'
  if(worker?.ready)worker.child.stdin.write(line)
  else t.pending.push(line)
}
function onEvent(e){
  const t=active
  if(e.event==='ready'){
    clearTimeout(loading)
    worker.ready=true
    if(!t)return standby()
    for(const line of t.pending) worker.child.stdin.write(line)
    t.pending=[]
    return
  }
  if(!t)return
  if(e.event==='error')return close(t,'音视频处理失败，请重新试一次。')
  if(e.event==='encoded'){
    // Drop temporary media as soon as native code has consumed it.
    const paths=t.files[e.index-1]
    if(paths)for(const path of paths)if(path)dispose(path)
  }
  if(e.event==='text')t.text+=e.text
  if(e.event==='done'&&!t.text.trim())return close(t,'模型没有给出文字回答。')
  notify(t,e)
  if(e.event==='done')close(t)
}
function launch(){
  if(worker)return
  reason=''
  const dir=mkdtempSync(join(tmpdir(),'minicpm-worker-'))
  const child=spawn(join(local,'build/bin/terra-omni'),[join(local,'model')],{
    cwd:dir,stdio:['pipe','pipe','ignore'],
    env:{HOME:process.env.HOME,PATH:'/usr/bin:/bin',TMPDIR:dir}
  })
  worker={child,ready:false}
  function failed(){
    if(worker?.child!==child)return
    reason='模型启动或运行失败，点击可重试'
    if(active)close(active,reason)
    else unload()
  }
  loading=setTimeout(failed,90000)
  child.once('error',failed)
  child.stdin.on('error',failed)
  child.once('close',()=>{dispose(dir);failed()})
  createInterface({input:child.stdout}).on('line',line=>{
    if(worker?.child!==child)return
    try{onEvent(JSON.parse(line))}catch{failed()}
  })
}
function decode64(s) {
  if(typeof s!=='string'||!s.length)throw Error('输入缺失')
  const b=Buffer.from(s,'base64')
  if(b.toString('base64')!==s)throw Error('音视频数据有误')
  return b
}
function input(t,x){
  if(!x||t.ended)throw Error('录音已结束')
  if(x.op==='start'&&!t.started&&typeof x.visual==='boolean'){
    t.started=true
    t.visual=x.visual
    write(t,{op:'start',visual:x.visual})
  }else if(x.op==='push'&&t.started){
    const index=t.files.length
    const pcm=decode64(x.audio)
    t.bytes+=pcm.length
    if(index>=12||pcm.length%2||pcm.length<3200||t.bytes>384000)throw Error('音频时长不符合要求')
    const audio=join(t.dir,index+'.wav')
    writeFileSync(audio,wave(pcm))
    let frame=''
    if(x.frame&&x.frame!==t.lastFrame){
      if(!t.visual)throw Error('未选择画面')
      const jpeg=decode64(x.frame)
      checkFrame(jpeg)
      frame=join(t.dir,index+'.jpg')
      writeFileSync(frame,jpeg)
      t.lastFrame=x.frame
    }
    if(t.visual&&!index&&!frame)throw Error('没有采集到窗口画面')
    t.files.push([audio,frame])
    write(t,{op:'push',units:[{audio,frame}]})
  }else if(x.op==='end'&&t.files.length){
    t.ended=true
    write(t,{op:'end'})
  }else throw Error('无效的请求顺序')
}
wss.on('connection',ws=>{
  ws.on('error',()=>ws.terminate())
  if(active){
    notify({ws},{event:'error',message:'本机模型正在处理另一段录音。'})
    ws.close();return
  }
  clearTimeout(idle)
  const t=active={ws,dir:mkdtempSync(join(tmpdir(),'minicpm-turn-')),pending:[],files:[],bytes:0,text:''}
  t.timer=setTimeout(()=>close(t,'推理超时，请重新尝试。'),115000)
  ws.on('close',()=>close(t,'连接中断'))
  ws.on('message',(data,isBinary)=>{
    if(t!==active)return
    try{
      if(isBinary)throw Error('请提供 JSON')
      input(t,JSON.parse(data))
    }catch(e){
      close(t,e instanceof SyntaxError||e.code?'无法读取输入。':e.message)
    }
  })
  launch()
  if(!worker.ready)notify(t,{event:'loading'})
})
const server=createServer((req,res)=>{
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src blob:; connect-src 'self' blob: ws://"+host+"; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
  res.setHeader('X-Content-Type-Options','nosniff')
  res.setHeader('Cross-Origin-Resource-Policy','same-origin')
  res.setHeader('Referrer-Policy','no-referrer')
  if(req.headers.host!==host||req.method!=='GET'||(req.headers.origin&&req.headers.origin!==origin)){
    res.writeHead(403).end();return
  }
  try{
    const url=new URL(req.url,origin)
    if(url.pathname==='/'){
      res.setHeader('Content-Type','text/html; charset=utf-8')
      res.end(readFileSync(panel))
      return
    }
    res.setHeader('Content-Type','application/json; charset=utf-8')
    if(url.pathname==='/status'){
      const message=worker?(worker.ready?'本地模型已就绪':'正在加载本地模型'):(reason||'本地模型待机 · 使用时加载')
      res.end(JSON.stringify({app:'terra-minicpm',ready:!worker||worker.ready,loaded:!!worker?.ready,busy:!!active,message}))
    }else if(url.pathname==='/sample')res.end(JSON.stringify(sample(url.searchParams.get('id')||'a')))
    else res.writeHead(404).end()
  }catch{res.writeHead(400).end()}
})
server.on('upgrade',(req,socket,head)=>{
  if(req.headers.origin!==origin||req.headers.host!==host||req.url!=='/listen')return socket.destroy()
  wss.handleUpgrade(req,socket,head,ws=>wss.emit('connection',ws))
})
function stop(){
  if(active)close(active,'本机服务已关闭。')
  unload()
  server.close()
  server.closeAllConnections()
}
process.on('SIGTERM',stop)
process.on('SIGINT',stop)
server.listen(port,'127.0.0.1',()=>{
  console.log('MiniCPM-o 4.5',origin)
  launch()
})
