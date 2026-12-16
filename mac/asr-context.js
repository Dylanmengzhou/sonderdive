// Offline selection only. The provider's tokenizer isn't available locally.
// UTF-8 byte counts including the JSON containers give a conservative budget.
const textBudget = 800
const wordBudget = 100
const maxLines = 20
const bytes = (text) => Buffer.byteLength(text, 'utf8')
const key = (text) => text.normalize('NFKC').toLowerCase().trim()
const cache = new WeakMap()
const words = new Intl.Segmenter('zh', { granularity: 'word' })
const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' })

// Drop a suspect utterance as a whole. Never strip a marker and retain its value.
const privateLabels = [
  '密码',
  '口令',
  '验证码',
  '密钥',
  '私钥',
  '令牌',
  '凭证',
  '助记词',
  '身份证',
  '银行卡',
  '信用卡',
  '手机号',
  '电话号码',
  '邮箱',
  '家庭住址',
  '收货地址',
  'password',
  'passcode',
  'passphrase',
  'secret',
  'apikey',
  'privatekey',
  'token',
  'bearer',
  'otp',
]
function plain(value, limit = 2048) {
  if (typeof value !== 'string' || value.length > limit || !value.isWellFormed()) return ''
  const raw = value.trim().normalize('NFC')
  if (!raw) return ''
  const normalized = key(raw)
  let digits = 0,
    contiguous = 0,
    compact = ''
  for (const c of normalized) {
    const u = c.codePointAt(0)
    if (
      u < 32 ||
      (u >= 127 && u <= 159) ||
      (u >= 0x2028 && u <= 0x202e) ||
      (u >= 0x2066 && u <= 0x2069) ||
      '@/:\\=<>{}[]|`_'.includes(c)
    )
      return ''
    if (c >= '0' && c <= '9' && ++digits >= 6) return ''
    if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
      if (++contiguous >= 24) return ''
    } else contiguous = 0
    if (c.trim() && c !== '-' && u !== 0x200b) compact += c
  }
  return privateLabels.some((label) => compact.includes(label)) ? '' : raw
}

function appName(value) {
  const name = plain(value, 64)
  return bytes(name) <= 56 ? name : ''
}

// Use aliases only to associate observations across UI languages. No installed
// name or alias enters the payload unless that name was actually observed.
function appIdentity(apps) {
  const aliases = new Map()
  for (const a of apps) {
    if (!a?.id) continue
    for (const name of [a.name, a.localized, ...(Array.isArray(a.aliases) ? a.aliases : [])]) {
      if (typeof name !== 'string' || !name.trim()) continue
      const k = key(name)
      if (!aliases.has(k)) aliases.set(k, a.id)
      else if (aliases.get(k) !== a.id) aliases.set(k, null)
    }
  }
  return (name) => aliases.get(key(name)) || key(name)
}

function terms(text) {
  const result = new Set()
  let previous = ''
  for (const word of words.segment(key(text))) {
    if (!word.isWordLike) {
      previous = ''
      continue
    }
    const token = word.segment
    if (token.length > 1) result.add(token)
    // Bigrams bridge changes in Chinese name segmentation across hypotheses.
    for (const c of token) {
      if (previous) result.add(previous + c)
      previous = c
    }
  }
  return result
}

function read(line) {
  const old = cache.get(line)
  if (old && old.source === line.text) return old
  const text = plain(line.text)
  if (!text) return
  const item = { source: line.text, text, normalized: key(text), terms: terms(text) }
  cache.set(line, item)
  return item
}

function clip(text, budget) {
  if (bytes(text) <= budget) return text
  let result = ''
  for (const { segment } of graphemes.segment(text)) {
    budget -= bytes(segment)
    if (budget < 0) break
    result += segment
  }
  return result.trimEnd()
}

export function asrContext({ lines = [], app = '', review = false, apps = [] } = {}) {
  const context_data = [],
    hotwords = []
  const stats = {
    lines: lines.length,
    eligible: 0,
    retrieved: 0,
    contexts: 0,
    hotwords: 0,
    contextBytes: 2,
    hotwordBytes: 2,
  }
  const result = { context_data, hotwords, stats }
  // Never feed a previous transcript or vocabulary into the approval channel.
  if (review) return result

  const identity = appIdentity(apps)
  const foreground = appName(app)
  const active = foreground && identity(foreground)
  const used = new Set()
  function hotword(name) {
    if (!name || used.has(key(name))) return
    used.add(key(name))
    const entry = { word: name }
    const size = bytes(JSON.stringify(entry)) + Number(hotwords.length > 0)
    if (stats.hotwordBytes + size > wordBudget) return
    hotwords.push(entry)
    stats.hotwordBytes += size
    stats.hotwords++
  }
  hotword(foreground)
  const rows = [],
    seen = new Set()
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (
      line?.role !== 'user' ||
      line.kind === 'review' ||
      line.private ||
      line.sensitive ||
      line.review ||
      line.reviewId != null
    )
      continue
    const activity = Array.isArray(line.activity) ? line.activity : []
    if (activity.some((a) => a?.op === 'type' || a?.key === 'cmd+v' || a?.private || a?.sensitive))
      continue
    const item = read(line)
    if (!item) continue
    const names = []
    for (let j = activity.length - 1; j >= 0; j--) {
      const action = activity[j]
      if (!['observed', 'foreground', 'dispatched'].includes(action?.kind)) continue
      const name = appName(action.app)
      if (name) names.push(name)
    }
    const matching = !!active && names.some((name) => identity(name) === active)
    for (const name of names) hotword(name)
    if (seen.has(item.normalized)) continue
    seen.add(item.normalized)
    rows.push({ item, i, matching })
  }
  stats.eligible = rows.length

  // Score distant turns by overlap with recent speech. Rare shared terms carry
  // more information than repeated navigation words. Scope is a signal, not a gate.
  const query = new Map()
  for (const [rank, row] of rows.slice(0, 3).entries()) {
    for (const term of row.item.terms) if (!query.has(term)) query.set(term, { rank, count: 0 })
  }
  if (foreground) {
    for (const term of terms(foreground)) query.set(term, { rank: 0, count: 0 })
  }
  for (const row of rows) {
    row.hits = []
    for (const term of row.item.terms) {
      const hit = query.get(term)
      if (hit) {
        hit.count++
        row.hits.push(hit)
      }
    }
  }
  for (const row of rows) {
    let score = 0
    for (const { count, rank } of row.hits) score += Math.log((rows.length + 1) / count) / (rank + 1)
    row.score = score / Math.sqrt(1 + row.item.terms.size) + (row.matching ? 3 : 0)
  }

  const selected = []
  const include = (row, limit) => {
    if (!row || selected.length >= maxLines || selected.includes(row)) return
    const room = textBudget - stats.contextBytes - bytes('{"text":""}') - Number(selected.length > 0)
    if (room <= 0 || (room < 16 && bytes(row.item.text) > room)) return
    const text = clip(row.item.text, Math.min(room, limit))
    if (!text) return
    const size = bytes(JSON.stringify({ text })) + Number(selected.length > 0)
    if (stats.contextBytes + size > textBudget) return
    selected.push(row)
    row.excerpt = text
    stats.contextBytes += size
  }
  for (const row of rows.slice(0, 4)) include(row, 96)
  const earlier = rows.slice(4).sort((a, b) => b.score - a.score || b.i - a.i)
  for (const row of earlier.slice(0, 2)) include(row, 128)
  // Retain the origin of the active task even after many near-identical follow-ups.
  include(
    rows.findLast((row) => row.matching),
    96,
  )
  for (const row of earlier) {
    if (selected.length >= maxLines || stats.contextBytes + 14 > textBudget) break
    include(row, 96)
  }
  selected.sort((a, b) => b.i - a.i)
  for (const row of selected) context_data.push({ text: row.excerpt })
  stats.contexts = selected.length
  stats.retrieved = selected.filter((row) => row.i < (rows[3]?.i ?? 0)).length
  return result
}
