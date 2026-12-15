import { WebSocket } from 'ws'
import { sample } from './media.js'
import { readFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
const base='http://127.0.0.1:19745'
const meta=JSON.parse(readFileSync(new URL('./.local/samples/meta.json',import.meta.url)))
const realtime=process.argv.includes('--paced')
const a=sample(), b=sample('b'), c=sample('c')
const rounds=[
  ['A',a.audio,[a.frames[0]],meta.a.expected],
  ['B',b.audio,[b.frames[0]],meta.b.expected],
  ['C',c.audio,[a.frames[0]],meta.c.expected],
  ['无画面',a.audio,[],null],
  ['画面切换',a.audio,[a.frames[0],a.frames[0],b.frames[0],b.frames[0]],meta.b.expected]
]
for(const [name,audio,images,expected] of rounds){
  const ws=new WebSocket('ws://127.0.0.1:19745/listen',{origin:base})
  const send=x=>ws.send(JSON.stringify(x))
  let start,stop,first,value='',encoded=0,beforeEnd=0
  const result=new Promise((resolve,reject)=>{
    ws.on('message',buf=>{
      const e=JSON.parse(buf)
      if(e.event==='encoded'){encoded++;if(!stop)beforeEnd++}
      if(e.event==='error')reject(Error(e.message))
      if(e.event==='text'){first??=performance.now();value+=e.text}
      if(e.event==='done')resolve(performance.now())
    })
    ws.on('error',reject)
    ws.on('close',()=>reject(Error('连接已断开')))
  })
  ws.on('open',async()=>{
    start=performance.now()
    send({op:'start',visual:!!images.length})
    const pcm=Buffer.from(audio,'base64'), step=realtime?32000:pcm.length
    for(let n=0;n<pcm.length;n+=step){
      const chunk=pcm.subarray(n,n+step)
      if(realtime)await wait(chunk.length/32)
      send({op:'push',audio:chunk.toString('base64'),frame:images[n/step]||''})
    }
    stop=performance.now()
    send({op:'end'})
  })
  const end=await result
  console.log(JSON.stringify({name,answer:value,expected,encoded,beforeEnd,firstMs:Math.round(first-stop),
    finishMs:Math.round(end-stop),wallMs:Math.round(end-start)}))
  if(expected&&!value.includes(expected))process.exitCode=1
  if(!realtime&&name==='无画面')break
}
