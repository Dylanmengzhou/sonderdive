// Held-out desktop fixture. All names and conversations are invented.
// Unlike the timetable the text starts at 16px and shrinks during window capture.
import { chromium } from 'playwright'
import { execFileSync } from 'node:child_process'
import { WebSocket } from 'ws'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { readPCM } from './media.js'

const data=[
  ['产品一组','资料已收到','11:26'],['设计一组','海报已定稿','11:23'],['产品二组','明天出发','10:49'],
  ['设计二组','周四开会','10:35'],['前端团队','测试通过了','10:28'],['后端团队','下周上线','10:15'],
]
const question='请告诉我，设计二组的最后一条消息是什么？'
const path=join(import.meta.dirname,'.local','tests')
mkdirSync(path,{recursive:true})
const wav=join(path,'chat.wav')
execFileSync('/usr/bin/say',['-v','Tingting','-r','155','--file-format=WAVE','--data-format=LEI16@16000','-o',wav,question])
const pcm=readPCM(wav)
const browser=await chromium.launch({headless:true})
try {
  for(const width of [1200,640]){
    const page=await browser.newPage({viewport:{width,height:700},offline:true})
    await page.setContent(`<html lang="zh"><style>
      body{margin:0;background:#f4f4f4;font:16px -apple-system,sans-serif;color:#151515}
      aside{width:310px;background:#fff;height:100%;border-right:1px solid #ddd}
      header{font-size:20px;font-weight:bold;padding:22px}section{padding:15px 20px;border-top:1px solid #eee;}
      small{display:block;color:#515151;font-size:15px;margin-top:6px}time{color:#888;font-size:12px;float:right}
      main{position:absolute;left:310px;right:0;top:45%;text-align:center;color:#999}
    </style><aside><header>聊天</header>${data.map(([name,msg,t])=>`<section><time>${t}</time><b>${name}</b><small>${msg}</small></section>`).join('')}</aside><main>选择一条会话</main></html>`)
    const raw=await page.screenshot()
    if(width===1200){
      await page.screenshot({path:join(path,'chat-source.jpg'),type:'jpeg',quality:98})
      if(process.argv.includes('--fixture'))break
    }
    const frame=await page.evaluate(async base64=>{
      const i=new Image()
      i.src='data:image/png;base64,'+base64
      await i.decode()
      const c=document.createElement('canvas'),s=Math.min(1,640/i.width,480/i.height)
      c.width=Math.floor(i.width*s);c.height=Math.floor(i.height*s)
      c.getContext('2d').drawImage(i,0,0,c.width,c.height)
      return c.toDataURL('image/jpeg',.85).split(',')[1]
    },raw.toString('base64'))
    await page.close()
    writeFileSync(join(path,'chat-'+width+'.jpg'),Buffer.from(frame,'base64'))
    const ws=new WebSocket('ws://127.0.0.1:19745/listen',{origin:'http://127.0.0.1:19745'})
    const send=e=>ws.send(JSON.stringify(e))
    let answer='',end,first
    const result=new Promise((resolve,reject)=>{
      ws.on('message',data=>{
        const x=JSON.parse(data)
        if(x.event==='error')reject(Error(x.message))
        if(x.event==='text'){first??=performance.now();answer+=x.text}
        if(x.event==='done')resolve()
      })
      ws.once('close',()=>reject(Error('连接中断')))
      ws.once('error',reject)
    })
    await new Promise(resolve=>ws.once('open',resolve))
    send({op:'start',visual:true})
    for(let i=0;i<pcm.length;i+=32000){
      const part=pcm.subarray(i,i+32000)
      await wait(part.length/32)
      send({op:'push',audio:part.toString('base64'),frame})
    }
    end=performance.now()
    send({op:'end'})
    await result
    console.log(JSON.stringify({width,question,answer,expected:data[3][1],firstMs:Math.round(first-end)}))
    if(!answer.includes(data[3][1]))process.exitCode=1
  }
} finally {await browser.close()}
