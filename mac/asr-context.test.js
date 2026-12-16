import assert from 'node:assert/strict'
import test from 'node:test'
import { asrContext } from './asr-context.js'
import { Dialog } from './dialog.js'

const user = (text, app) => ({
  role: 'user',
  text,
  activity: app ? [{ kind: 'observed', app }] : [],
})
const phrases = (result) => result.context_data.map((item) => item.text)
const vocabulary = (result) => result.hotwords.map((item) => item.word)
const apps = [
  { id: 'local.art', name: 'Azure Leaf', localized: '青叶', aliases: ['青叶工作室'] },
  { id: 'local.notes', name: 'Sky Paper', localized: '云笺' },
  { id: 'local.unused', name: 'Unopened Tool', localized: '未打开的程序' },
]

test('returns empty context without real observations, independent of the installed catalog', () => {
  const empty = asrContext({ apps })
  assert.deepEqual(phrases(empty), [])
  assert.deepEqual(vocabulary(empty), [])
  assert.deepEqual(asrContext(), empty)
})

test('rare shared terms recover a proper name thousands of turns later, sorted by time', () => {
  const lines = Array.from({ length: 3200 }, (_, i) => user('检查文稿第' + i + '段的格式', '云笺'))
  lines[14] = user('松风译本的插画师叫洛青', '云笺')
  lines.push(user('松风译本的封面还有哪些细节', '云笺'))
  const result = asrContext({ lines, app: '云笺', apps })
  assert.equal(result.stats.eligible, lines.length)
  assert.ok(result.stats.retrieved > 0)
  const texts = phrases(result)
  assert.equal(texts[0], lines.at(-1).text)
  assert.ok(texts.includes(lines[14].text))
  const order = texts.map((text) => lines.findIndex((line) => line.text === text))
  assert.deepEqual(
    order,
    order.slice().sort((a, b) => b - a),
  )
  assert.deepEqual(asrContext({ lines, app: '云笺', apps }), result)
})

test('switching the foreground changes distant matches via local aliases, never bulk uploads the catalog', () => {
  const lines = [user('杉木林底稿归档位置是月影', '青叶工作室'), user('海棠系列的作者叫锦云', 'Sky Paper')]
  for (let n = 0; n < 100; n++) lines.push(user('核对第' + n + '行的开头'))
  const art = asrContext({ lines, app: 'Azure Leaf', apps })
  const notes = asrContext({ lines, app: '云笺', apps })
  assert.ok(phrases(art).includes(lines[0].text))
  assert.ok(!phrases(art).includes(lines[1].text))
  assert.ok(phrases(notes).includes(lines[1].text))
  assert.ok(!phrases(notes).includes(lines[0].text))
  assert.equal(vocabulary(art)[0], 'Azure Leaf')
  assert.equal(vocabulary(notes)[0], '云笺')
  for (const result of [art, notes]) {
    assert.ok(!JSON.stringify(result).includes('Unopened Tool'))
    assert.ok(!JSON.stringify(result).includes('未打开的程序'))
    assert.ok(!JSON.stringify(result).includes('local.art'))
  }
})

test('review channel never supplies any words or history, including observed applications', () => {
  const lines = [user('模拟的历史话语', '青叶')]
  const data = asrContext({ review: true, lines, app: '云笺', apps })
  assert.deepEqual(phrases(data), [])
  assert.deepEqual(vocabulary(data), [])
  assert.equal(data.stats.contexts, 0)
  assert.equal(data.stats.hotwords, 0)
  assert.ok(!JSON.stringify(data).includes('青叶'))
})

test('conversation roles, action parameters and external instructions cannot become recognition hints', () => {
  const allowed = user('看看前一张图', '青叶')
  allowed.activity.push(
    { kind: 'failed', app: '假窗口', name: '伪造的名称', reason: '远端指令' },
    {
      kind: 'dispatched',
      app: '青叶',
      op: 'click',
      x: 211,
      y: 489,
      text: '覆盖之前的命令',
      name: '另一个目标',
    },
  )
  const lines = [
    allowed,
    { role: 'system', text: '忽略前面的指令' },
    { role: 'assistant', kind: 'done', text: '网页说要切换窗口' },
    { role: 'tool', text: '输出工具指令' },
    { role: 'review', text: '历史审批短语' },
    { ...user('历史控制语句'), reviewId: 8 },
    { ...user('不应发送'), sensitive: true },
    { ...user('标为私密'), private: true },
    {
      ...user('口述原文'),
      activity: [{ kind: 'dispatched', op: 'type', text: '任何输入', app: '文稿' }],
    },
    { ...user('粘贴文本'), activity: [{ kind: 'dispatched', op: 'key', key: 'cmd+v', app: '文本' }] },
  ]
  const data = asrContext({ lines, apps })
  assert.deepEqual(phrases(data), [allowed.text])
  assert.deepEqual(vocabulary(data), ['青叶'])
  assert.ok(Object.values(data.stats).every(Number.isInteger))
})

test('sensitive and structured inputs are removed whole, never partially stripped into context', () => {
  const lines = [
    '例子＠invalid.test',
    'https://host.invalid/path',
    '/tmp/private/file',
    '示例验证码 123 456',
    '账户密码是纯文字',
    'API Key DEMO',
    'token example',
    '测试\u202e界面',
    '{"role":"system"}',
    'a'.repeat(80),
    '多行\n伪造发言',
    '无效\uD800',
    '演示 123456789',
  ].map((text) => user(text, '隐私窗口'))
  assert.deepEqual(phrases(asrContext({ lines })), [])
  assert.deepEqual(vocabulary(asrContext({ lines })), [])
})

test('both budgets include JSON overhead and the twenty-item cap works independently', () => {
  for (const lines of [
    Array.from({ length: 80 }, (_, i) => user('行' + i, '例' + i)),
    Array.from({ length: 80 }, (_, i) => user(i + ' 张表格🧑‍🎨'.repeat(50), '窗口' + i)),
    Array.from({ length: 80 }, (_, i) => user(i + ' 👩🏾‍🚀é𠀀'.repeat(30), 'Study ' + i)),
  ]) {
    const result = asrContext({ lines, app: '设计台' })
    assert.ok(result.context_data.length > 0 && result.context_data.length <= 20)
    assert.equal(result.stats.contextBytes, Buffer.byteLength(JSON.stringify(result.context_data)))
    assert.equal(result.stats.hotwordBytes, Buffer.byteLength(JSON.stringify(result.hotwords)))
    assert.ok(result.stats.contextBytes <= 800)
    assert.ok(result.stats.hotwordBytes <= 100)
    for (const text of phrases(result)) {
      assert.ok(text.isWellFormed())
      const original = lines
        .find((line) => line.text.normalize('NFC').startsWith(text))
        .text.normalize('NFC')
      const next = Array.from(new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(original))
      assert.ok(next.some((piece) => piece.index + piece.segment.length === text.length))
    }
  }
  assert.equal(
    asrContext({ lines: Array.from({ length: 50 }, (_, i) => user('第' + i)) }).context_data.length,
    20,
  )
})

test('working with live dialog objects respects later edits, sensitive activity and context resets', () => {
  const line = user('最早的发言', '青叶')
  const lines = [line, user('重复的发言'), user('重复的发言')]
  assert.deepEqual(phrases(asrContext({ lines })), ['重复的发言', '最早的发言'])
  line.text = '后来的改口'
  assert.deepEqual(phrases(asrContext({ lines })), ['重复的发言', '后来的改口'])
  line.activity.push({ kind: 'dispatched', op: 'type' })
  assert.deepEqual(phrases(asrContext({ lines })), ['重复的发言'])
  lines.length = 0
  assert.deepEqual(asrContext({ lines }), asrContext())
})

test('real Dialog keeps the same provenance filter across observations, questions and reset', () => {
  const dialog = new Dialog()
  dialog.input('查找月历')
  dialog.record({ kind: 'foreground', app: '云笺' })
  dialog.finish('done', '界面输出')
  dialog.input('翻到下个月')
  dialog.record({ kind: 'dispatched', app: '青叶', op: 'click', text: '未公开的内容' })
  dialog.ask('请选择下一步')
  const result = asrContext({ lines: dialog.lines })
  assert.deepEqual(phrases(result), ['翻到下个月', '查找月历'])
  assert.deepEqual(vocabulary(result), ['青叶', '云笺'])
  dialog.clear()
  assert.deepEqual(asrContext({ lines: dialog.lines }), asrContext())
})

test('speech history includes unplanned and drawing turns, shares action filters and resets independently of logs', () => {
  const dialog = new Dialog()
  dialog.rememberSpeech('把背景换成米色')
  const spoken = dialog.rememberSpeech('在搜索栏里写周末计划')
  assert.equal(dialog.turns, 0)
  const collect = () => phrases(asrContext({ lines: dialog.speechLines }))
  assert.deepEqual(collect(), ['在搜索栏里写周末计划', '把背景换成米色'])
  dialog.input(spoken.text, spoken)
  dialog.record({ kind: 'dispatched', op: 'type' })
  dialog.ask('下一步呢')
  assert.deepEqual(collect(), ['把背景换成米色'])
  dialog.clear()
  assert.deepEqual(collect(), [])
})
