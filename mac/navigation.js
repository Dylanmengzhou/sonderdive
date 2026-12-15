const aliases = {
  计算器: 'Calculator',
  计算机: 'Calculator',
  浏览器: 'Safari',
  苹果浏览器: 'Safari',
  谷歌浏览器: 'Google Chrome',
  备忘录: 'Notes',
  笔记: 'Notes',
  文本编辑: 'TextEdit',
  文本编辑器: 'TextEdit',
  访达: 'Finder',
  照片: 'Photos',
  地图: 'Maps',
  日历: 'Calendar',
  时钟: 'Clock',
  提醒事项: 'Reminders',
  音乐: 'Music',
  邮件: 'Mail',
  预览: 'Preview',
  信息: 'Messages',
  天气: 'Weather',
  系统设置: 'System Settings',
  微信: 'WeChat',
  词典: 'Dictionary',
  国际象棋: 'Chess',
}
const locked = new Set([
  'com.apple.terminal',
  'com.googlecode.iterm2',
  'com.apple.scripteditor2',
  'com.apple.automator',
  'com.apple.shortcuts',
  'com.apple.passwords',
  'com.apple.keychainaccess',
  'com.mitchellh.ghostty',
  'dev.warp.warp-stable',
  'com.agilebits.onepassword7',
  'com.1password.1password',
  'com.bitwarden.desktop',
  'org.alacritty',
  'net.kovidgoyal.kitty',
])
export function permitted(id) {
  if (locked.has(id.toLowerCase())) throw Error('当前应用不支持语音操作，请手动接管')
}
export const norm = (s) =>
  Array.from(s.normalize('NFKC').toLowerCase())
    .filter((c) => c.trim())
    .join('')
export function lookup(apps, name) {
  const key = norm(name)
  const direct = apps.filter((a) =>
    [a.name, a.localized, ...(a.aliases ?? [])].some((n) => n && norm(n) === key),
  )
  const candidates = direct.length
    ? direct
    : apps.filter((a) => norm(a.name) === norm(aliases[key] || ''))
  const ids = new Set(candidates.map((a) => a.id))
  if (ids.size !== 1) return
  const id = [...ids][0]
  permitted(id)
  return id
}

// This grammar accepts a complete navigation clause, optionally followed by
// another clause. A mere substring or an app mentioned in dictation never starts it.
const leads = ['麻烦你', '给我', '帮我', '帮忙', '请你', '请', '算了', '然后', '先', '嗯', '啊']
const openVerbs = ['打开一下', '打开', '启动', '切换到', '切到', 'open', 'launch']
const searchVerbs = ['搜索', '搜一下', '查找', '找到', '找一下']
const connectors = [
  '然后',
  '接下来',
  '接着',
  '再',
  '并且',
  '并',
  '帮我',
  '给我',
  '，',
  ',',
  'andthen',
  'and',
]
const endings = new Set(['', '吧', '一下', '一下吧', '啊', '呀', '呢', '。', '吧。'])
const directions = [
  [['向下滚动', '往下滚动', '下滚', '向下翻页', '下一页', '往下翻', '向下滑动'], 480],
  [['向上滚动', '往上滚动', '上滚', '向上翻页', '上一页', '往上翻', '向上滑动'], -480],
]

function stripLeads(text) {
  for (let i = 0; i < 4; i++) {
    const word = leads.find((word) => text.startsWith(word))
    if (!word) break
    text = text.slice(word.length)
  }
  return text
}
function continuation(tail) {
  if (endings.has(tail)) return { complete: true, rest: '' }
  const join = connectors.find((word) => tail.startsWith(word))
  if (join) return { complete: false, rest: tail.slice(join.length) }
  if (searchVerbs.some((word) => tail.startsWith(word))) return { complete: false, rest: tail }
}

const registries = new WeakMap()
function names(apps) {
  if (!registries.has(apps)) {
    const keys = new Set(Object.keys(aliases))
    for (const app of apps)
      for (const name of [app.name, app.localized, ...(app.aliases ?? [])])
        if (name) keys.add(norm(name))
    registries.set(
      apps,
      [...keys].filter(Boolean).sort((a, b) => b.length - a.length),
    )
  }
  return registries.get(apps)
}

export function navigation(raw, apps) {
  const text = stripLeads(norm(raw))
  const verb = openVerbs.find((v) => text.startsWith(v))
  if (verb) {
    const body = text.slice(verb.length)
    if (!body) return
    const choices = names(apps)
    for (const name of choices) {
      if (!body.startsWith(name)) continue
      const clause = continuation(body.slice(name.length))
      if (!clause) continue
      const appID = lookup(apps, name)
      if (!appID) return
      const ambiguousPrefix =
        clause.complete &&
        choices.some(
          (long) =>
            long.length > name.length &&
            long.startsWith(name) &&
            apps.some(
              (app) =>
                app.id !== appID &&
                [app.name, app.localized, ...(app.aliases ?? [])].some((s) => s && norm(s) === long),
            ),
        )
      return { op: 'open', name, appID, ambiguousPrefix, ...clause }
    }
    return
  }
  for (const [words, dy] of directions) {
    const word = words.find((v) => text.startsWith(v))
    if (!word) continue
    const clause = continuation(text.slice(word.length))
    if (clause) return { op: 'scroll', dy, ...clause }
  }
  if (searchVerbs.some((word) => text.startsWith(word) && text.length > word.length))
    return { op: 'focusSearch', complete: false }
}

// An indirect request needs semantic confirmation. Only nominate a single
// installed application explicitly named as a destination or tool. A mention
// inside a local command (including dictation) never triggers an API call.
export function destination(raw, apps) {
  const text = norm(raw)
  if (text.length < 5 || text.length > 120) return
  const start = stripLeads(text)
  if (
    [
      ...openVerbs,
      ...searchVerbs,
      '点击',
      '点一下',
      '按一下',
      'click',
      '输入',
      '听写',
      '键入',
      'type',
    ].some((v) => start.startsWith(v))
  )
    return
  const candidates = []
  const catalog = names(apps)
  for (const name of catalog) {
    if (name.length < 2) continue
    const position = text.indexOf(name)
    if (position < 1) continue
    const lead = text.slice(0, position)
    if (
      !['去', '用', '在', '到', '进', '切至', '开启', '启动', '打开', '进入', 'using', 'in', 'to'].some(
        (v) => lead.endsWith(v),
      )
    )
      continue
    if (
      catalog.some(
        (long) =>
          long.length > name.length &&
          long.startsWith(name) &&
          (long.startsWith(text.slice(position)) || text.slice(position).startsWith(long)),
      )
    )
      continue
    let appID
    try {
      appID = lookup(apps, name)
    } catch {
      return
    }
    if (appID)
      candidates.push({ op: 'open', name, appID, following: text.length - position - name.length })
  }
  if (candidates.length === 1) return candidates[0]
}
