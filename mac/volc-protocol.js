import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import WebSocket from 'ws'

const endpoint = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async'
const resource = 'volc.seedasr.sauc.duration'
const limit = 512 * 1024

// Never accept a destination from settings. The speech provider (not the
// generic OpenAI-compatible model provider) holds the Doubao Speech key.
export async function readVolcKey(path = join(homedir(), '.sonder/settings.json')) {
  try {
    const { speech } = JSON.parse(await readFile(path, 'utf8'))
    const key = speech?.apiKey?.trim()
    if (typeof speech?.model?.endpoint !== 'string') throw Error()
    const url = new URL(speech.model.endpoint)
    if (
      key &&
      url.protocol === 'https:' &&
      url.origin === 'https://openspeech.bytedance.com' &&
      !url.username &&
      !url.password
    )
      return key
  } catch {}
  throw Error('Sonder 未配置火山语音密钥')
}

export function openVolc(key) {
  const id = randomUUID()
  return new WebSocket(endpoint, {
    headers: {
      'X-Api-Key': key,
      'X-Api-Resource-Id': resource,
      'X-Api-Connect-Id': id,
      'X-Api-Request-Id': id,
      'X-Api-Sequence': '-1',
    },
    followRedirects: false,
    handshakeTimeout: 2500,
    perMessageDeflate: false,
    maxPayload: limit,
  })
}

export function configPacket({ context_data = [], hotwords = [] } = {}) {
  const limited = (items, field, max, count) => {
    if (!Array.isArray(items) || items.length > count) throw Error('invalid_context')
    const clean = Array.from(items, (entry) => {
      if (typeof entry?.[field] !== 'string' || !entry[field].trim() || !entry[field].isWellFormed())
        throw Error('invalid_context')
      return { [field]: entry[field] }
    })
    if (Buffer.byteLength(JSON.stringify(clean)) > max) throw Error('invalid_context')
    return clean
  }
  context_data = limited(context_data, 'text', 800, 20)
  hotwords = limited(hotwords, 'word', 100, 100)
  const context = {}
  if (context_data.length) Object.assign(context, { context_type: 'dialog_ctx', context_data })
  if (hotwords.length) context.hotwords = hotwords
  const request = {
    model_name: 'bigmodel',
    enable_nonstream: true,
    enable_punc: false,
    enable_itn: true,
    enable_ddc: false,
    show_utterances: true,
    result_type: 'full',
  }
  if (hotwords.length || context_data.length) request.corpus = { context: JSON.stringify(context) }
  return packet(
    1,
    Buffer.from(
      JSON.stringify({
        user: { uid: randomUUID() },
        audio: { format: 'pcm', codec: 'raw', rate: 16000, bits: 16, channel: 1 },
        request,
      }),
    ),
    false,
  )
}

export const audioPacket = (pcm, last = false) => packet(2, pcm, last)

function packet(type, bytes, last) {
  const body = gzipSync(bytes, { level: 1 })
  const header = Buffer.alloc(8)
  header[0] = 0x11
  header[1] = (type << 4) | (last ? 2 : 0)
  header[2] = type === 1 ? 0x11 : 1
  header.writeUInt32BE(body.length, 4)
  return Buffer.concat([header, body])
}

// Keep provider diagnostics numeric. A raw error payload may contain user
// input or authentication metadata, and must never appear in the audit.
export function readPacket(data) {
  if (!Buffer.isBuffer(data) || data.length < 8 || data.length > limit || data[0] >> 4 !== 1)
    throw Error('invalid_packet')
  const kind = data[1] >> 4,
    flags = data[1] & 15,
    compression = data[2] & 15
  let offset = (data[0] & 15) * 4
  if (offset < 4 || offset + 4 > data.length) throw Error('invalid_header')
  if (kind === 15) return { error: 'service_' + data.readUInt32BE(offset) }
  if (kind !== 9 || flags > 3 || data[2] >> 4 !== 1 || compression > 1) throw Error('invalid_response')
  if (flags & 1) offset += 4
  if (offset + 4 > data.length || data.readUInt32BE(offset) !== data.length - offset - 4)
    throw Error('invalid_length')
  const raw = data.subarray(offset + 4)
  let json
  try {
    json = JSON.parse((compression ? gunzipSync(raw, { maxOutputLength: limit }) : raw).toString('utf8'))
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw Error()
  } catch {
    throw Error('invalid_payload')
  }
  if (Object.hasOwn(json, 'code') && !Number.isSafeInteger(json.code)) throw Error('invalid_payload')
  if (Number.isInteger(json.code) && ![0, 1000, 20000000].includes(json.code))
    return { error: 'service_' + json.code }
  const value = Array.isArray(json.result) ? json.result[0] : json.result
  if (value?.text != null && typeof value.text !== 'string') throw Error('invalid_text')
  return { text: value?.text?.trim() ?? '', last: Boolean(flags & 2) }
}
