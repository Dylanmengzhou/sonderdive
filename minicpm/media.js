import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export function wave(pcm) {
  const h=Buffer.alloc(44)
  h.write('RIFF'); h.writeUInt32LE(pcm.length+36,4); h.write('WAVEfmt ',8)
  h.writeUInt32LE(16,16); h.writeUInt16LE(1,20); h.writeUInt16LE(1,22)
  h.writeUInt32LE(16000,24); h.writeUInt32LE(32000,28)
  h.writeUInt16LE(2,32); h.writeUInt16LE(16,34)
  h.write('data',36); h.writeUInt32LE(pcm.length,40)
  return Buffer.concat([h,pcm])
}

export function readPCM(file) {
  const b=readFileSync(file)
  if(b.toString('ascii',0,4)!=='RIFF'||b.toString('ascii',8,12)!=='WAVE') throw Error('需要 WAV 音频')
  let valid=false
  for(let i=12;i+8<=b.length;){
    const name=b.toString('ascii',i,i+4), n=b.readUInt32LE(i+4)
    i+=8
    if(i+n>b.length)break
    if(name==='fmt '&&n>=16) valid=b.readUInt16LE(i)===1&&b.readUInt16LE(i+2)===1&&
       b.readUInt32LE(i+4)===16000&&b.readUInt16LE(i+14)===16
    if(valid&&name==='data')return b.subarray(i,i+n)
    i+=n+(n&1)
  }
  throw Error('需要 16 kHz 单声道 PCM16 音频')
}

export function sample(id='a'){
  if(!['a','b','c'].includes(id))throw Error('未知示例')
  const folder=join(import.meta.dirname,'.local','samples')
  const audio=readPCM(join(folder,(id==='c'?'c':'a')+'.wav')).toString('base64')
  const frame=readFileSync(join(folder,(id==='b'?'b':'a')+'.jpg')).toString('base64')
  const description=JSON.parse(readFileSync(join(folder,'meta.json'),'utf8'))[id].question
  return {audio,frames:[frame],description}
}

// Only baseline JPEGs of bounded dimensions produced by the capture canvas.
export function checkFrame(b){
  if(b.length<4 || b.length>450000 || b.readUInt16BE(0)!==0xffd8 ||
      b.readUInt16BE(b.length-2)!==0xffd9) throw Error('无效画面')
  for(let i=2;i+9<b.length;){
    if(b[i++]!==255) break
    const type=b[i++], len=b.readUInt16BE(i)
    if(len<2||i+len>b.length||type===0xda)break
    if((type===0xc0||type===0xc2)&&len>=8){
      const height=b.readUInt16BE(i+3),width=b.readUInt16BE(i+5)
      if(height>0&&height<=480&&width>0&&width<=640)return
      break
    }
    i+=len
  }
  throw Error('画面必须是 640 × 480 以内的 JPEG')
}
