const $ = id => document.getElementById(id)
const protocol = {
  chat: ['http://localhost:11434/v1', '/chat/completions', 'reasoning_effort'],
  openai: ['https://api.openai.com/v1', '/responses', 'reasoning.effort'],
  anthropic: ['https://api.anthropic.com/v1', '/messages', 'output_config.effort'],
  deepseek: ['https://api.deepseek.com', '/chat/completions', 'reasoning_effort']
}
// A preset for Responses. Keep the stored protocol and Keychain identity
// identical to a manually configured entry for this endpoint.
const tokrouter = {baseURL:'https://aigc.sankuai.com/v1', model:'tokrouter.gpt-6.2-sol-m17'}
const routerModel = model => /^tokrouter\..+/.test(model.trim())

function apiChoice(entry) {
  if (entry.api === 'openai' && routerModel(entry.model)) {
    try {
      if (new URL(endpoint(entry)).href === tokrouter.baseURL + '/responses') return 'tokrouter'
    } catch { /* The address may still be in progress. */ }
  }
  return entry.api
}

function uuid() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('').toUpperCase()
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-')
}
function blank() {
  return {id:uuid(),name:'',model:'',api:'chat',baseURL:'',usesOCR:false,levels:[],selectedLevel:null,hasKey:false}
}
function local(entry) {
  try { return ['127.0.0.1','localhost','[::1]'].includes(new URL(entry.baseURL).hostname) }
  catch { return false }
}
function endpoint(entry) {
  const base = entry.baseURL.trim().replace(/\/+$/, '')
  const suffix = protocol[entry.api][1]
  return !base || base.endsWith(suffix) ? base : base + suffix
}
function icon(name) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const use = document.createElementNS(el.namespaceURI, 'use')
  use.setAttribute('href', '#' + name)
  el.append(use)
  return el
}
function button(title, symbol, click) {
  const node = document.createElement('button')
  node.title = title
  node.setAttribute('aria-label',title)
  node.append(icon(symbol))
  node.onclick = click
  return node
}

export function modelScreen(invoke, ask) {
  const windows = navigator.platform.startsWith('Win')
  const storage = windows ? '本机加密存储' : '本机钥匙串'
  if(windows){
    $('key-state').title='密钥已在本机加密保存。输入新密钥可替换。'
    $('forget-note').textContent='保存后将移除本机密钥。'
  }
  let library, page, draft, original, cloud, forget, busy = false, generation = 0
  const call = request => invoke('settings', {request})
  const speech = () => page === 'speech'
  const active = () => draft.id === library.active
  const changed = () => !!$('secret').value || forget || (speech()
    ? cloud !== library.cloudSpeech : JSON.stringify(original) !== JSON.stringify(draft))
  const selection = () => library.entries.find(e => e.id === library.active)?.id || library.entries[0]?.id || 'new'
  const sameEndpoint = () => original.api === draft.api && endpoint(original) === endpoint(draft)
  function feedback(error = '') {
    $('status').textContent = String(error)
    $('saved').hidden = true
  }
  function setBusy(flag) {
    busy = flag
    $('models').inert = flag
    $('models').setAttribute('aria-busy',String(flag))
  }
  function clear() {
    generation++
    setBusy(false)
    $('secret').value = ''
    library = draft = original = page = undefined
    $('entries').replaceChildren()
    for (const key of ['name','model','baseURL']) $(key).value = ''
    $('levels').replaceChildren()
    feedback()
  }
  async function present({message, reload, unsupported}) {
    if (library && !reload) return
    clear()
    const ticket = generation
    setBusy(true)
    try {
      if (unsupported) throw message
      const data = await call({op:'load'})
      if (generation !== ticket) return
      library = data
      load(selection())
      feedback(message || '')
    } catch(error) {
      if (generation !== ticket) return
      $('heading').textContent = '模型设置'
      $('subtitle').textContent = '设置暂不可用'
      $('models').classList.add('unavailable')
      $('cancel').textContent = '关闭'
      feedback(error)
    } finally {
      if (generation === ticket) setBusy(false)
    }
  }
  function load(next) {
    $('models').classList.remove('unavailable')
    page = next
    const choice = library.entries.find(e => e.id === page) || blank()
    original = {selectedLevel:null, ...choice}
    draft = structuredClone(original)
    cloud = library.cloudSpeech
    forget = false
    $('secret').value = ''
    for (const key of ['name','model','baseURL']) $(key).value = draft[key]
    $('heading').textContent = speech() ? '语音识别' : page === 'new' ? '添加模型' : draft.name || draft.model
    $('heading').title = $('heading').textContent
    $('rename').hidden = speech() || page === 'new'
    $('alias').hidden = page !== 'new'
    $('current').hidden = !active()
    $('subtitle').textContent = speech() ? '适用于所有模型' : active() ? '更改将在下次聆听时生效' : ''
    editLevels(false)
    $('form').hidden = $('visual').hidden = speech()
    $('speech').hidden = $('speech-note').hidden = !speech()
    document.querySelector('.scroll').scrollTop = 0
    sidebar()
    levels()
    update()
  }
  async function pick(next) {
    if (busy || !library || page === next) return
    if (changed() && !await ask('放弃未保存的修改？','','放弃修改','继续编辑')) return
    load(next)
  }
  async function close() {
    if (busy) return
    if (library && changed() && !await ask('放弃未保存的修改？','','放弃修改','继续编辑')) return
    $('secret').value = ''
    await invoke('dismiss')
  }
  function sidebar() {
    const entries = $('entries')
    const top = entries.parentElement.scrollTop
    entries.replaceChildren()
    function add(id, symbol, title, summary) {
      const row = button(title,symbol,() => pick(id))
      row.className = 'item'
      row.classList.toggle('selected',page === id)
      row.setAttribute('aria-current',String(page === id))
      const name = document.createElement('span')
      name.textContent = title
      const caption = document.createElement('small')
      caption.textContent = summary
      name.append(caption)
      row.append(name)
      if (id === library.active) {
        const check = document.createElement('i')
        check.textContent = '✓'
        row.setAttribute('aria-label',title + '，已启用')
        row.append(check)
      }
      entries.append(row)
    }
    $('add').classList.toggle('selected',page === 'new')
    for (const e of library.entries) {
      const choice = apiChoice(e)
      const summary = [...$('api').options].find(o => o.value === choice)?.text
      add(e.id,local(e)?'computer':'layers',e.name || e.model,summary)
    }
    $('provider').textContent = library.cloudSpeech ? '火山引擎' : '本机识别'
    $('speech-link').classList.toggle('selected',speech())
    entries.parentElement.scrollTop = top
    entries.parentElement.querySelector('.selected')?.scrollIntoView({block:'nearest'})
  }
  function editLevels(open) {
    $('editor').hidden = !open
    $('manage').textContent = open ? '收起档位' : '管理档位'
    $('manage').setAttribute('aria-expanded',String(open))
    if (open) $('editor').scrollIntoView({block:'nearest'})
  }
  function effortOptions() {
    const options = draft.levels.map(l => new Option(l.label.trim() || l.value.trim() || '新档位',l.id))
    $('effort').replaceChildren(new Option('不指定',''), ...options, new Option('添加档位…','add'))
    $('effort').value = draft.selectedLevel || ''
  }
  function levels() {
    effortOptions()
    $('levels').replaceChildren()
    for (const level of draft.levels) {
      const row = document.createElement('div')
      row.className = 'level'
      const radio = document.createElement('input')
      radio.type = 'radio'
      radio.name = 'level'
      radio.checked = draft.selectedLevel === level.id
      radio.onchange = () => { draft.selectedLevel = level.id; effortOptions(); update() }
      radio.setAttribute('aria-label','使用档位 ' + level.label)
      row.append(radio)
      for (const [prop, title, hint] of [['label','档位名称','显示名称，如 深度'], ['value','档位接口值','接口值，如 high']]) {
        const input = document.createElement('input')
        input.value = level[prop]
        input.placeholder = hint
        input.spellcheck = false
        input.setAttribute('aria-label',title)
        input.oninput = () => {
          level[prop] = input.value
          effortOptions()
          radio.setAttribute('aria-label','使用档位 ' + level.label)
          update()
        }
        row.append(input)
      }
      const remove = button('删除档位','minus',() => {
        draft.levels = draft.levels.filter(l => l !== level)
        if (draft.selectedLevel === level.id) draft.selectedLevel = null
        levels()
        update()
      })
      remove.className = 'plain'
      row.append(remove)
      $('levels').append(row)
    }
  }
  function update() {
    feedback()
    const dirty = changed()
    const [base,suffix,param] = protocol[draft.api]
    $('api').value = apiChoice(draft)
    $('baseURL').placeholder = base
    $('baseURL').title = endpoint(draft)
    $('official').hidden = draft.api === 'chat' || draft.baseURL === base || $('api').value === 'tokrouter'
    $('suffix').hidden = !draft.baseURL || draft.baseURL.trim().replace(/\/+$/, '').endsWith(suffix)
    $('suffix').textContent = '+ ' + suffix
    $('endpoint-change').hidden = !original.hasKey || sameEndpoint() || !!$('secret').value
    const savedKey = speech() ? library.hasSpeechKey : original.hasKey && sameEndpoint()
    const showKey = savedKey && !$('secret').value
    $('secret-label').textContent = speech() ? '火山引擎 API 密钥' : 'API 密钥'
    $('credential').hidden = speech() && !cloud && !savedKey
    $('secret').hidden = speech() && !cloud
    $('secret').parentElement.hidden = $('secret').hidden
    $('secret').placeholder = savedKey && !forget ? '••••••••••••••••'
      : !speech() && local(draft) ? '本机免密服务可留空' : '输入密钥，保存在' + storage
    $('key-state').hidden = !showKey || forget
    $('forget').hidden = !showKey || (!speech() && !local(draft))
    $('forget').textContent = forget ? '撤销移除' : '移除'
    $('secret').title = savedKey && !forget ? '留空保留现有密钥' : '密钥将保存在' + storage
    $('forget-note').hidden = !forget
    $('ocr').setAttribute('aria-pressed',String(draft.usesOCR))
    $('image').setAttribute('aria-pressed',String(!draft.usesOCR))
    $('visual-note').textContent = draft.usesOCR
      ? '发送本机识别的文字、位置和会话上下文'
      : '将屏幕截图和会话上下文发送给模型'
    $('level-note').textContent = '接口参数 ' + param + '，不指定时省略。'
    for (const btn of document.querySelectorAll('[data-cloud]')) {
      btn.setAttribute('aria-pressed',String(btn.dataset.cloud === String(cloud)))
    }
    $('delete').hidden = speech() || page === 'new'
    $('cancel').textContent = dirty ? '取消' : '完成'
    const done = (speech() || active()) && !dirty
    $('cancel').classList.toggle('finish',done)
    $('only-save').hidden = speech() || active() || !library.active || (page !== 'new' && !dirty)
    $('save').textContent = speech() || active() ? '保存更改' : dirty || page === 'new' ? '保存并启用' : '启用模型'
    $('save').disabled = $('save').hidden = done
  }
  async function commit(activate = true, remove = false) {
    if (!library || busy) return
    if (remove && !await ask('删除这个模型？','同时删除该配置在本机保存的密钥。其他模型和日志会保留。','删除')) return
    const ticket = generation
    const replacement = $('secret').value
    const request = remove ? {op:'remove',id:draft.id}
      : speech() ? {op:'speech',cloud,replacement,forget}
      : {op:'save',entry:draft,activate,replacement,forget}
    feedback()
    setBusy(true)
    $('status').textContent = '正在保存…'
    try {
      const result = await call(request)
      if (generation !== ticket) return
      library = result
      load(remove ? selection() : speech() ? 'speech' : draft.id)
      $('saved').hidden = remove
    } catch(error) {
      if (generation === ticket) feedback(error)
    } finally {
      if (generation === ticket) setBusy(false)
    }
  }
  for (const id of ['name','model','baseURL','secret']) {
    const field = $(id)
    field.spellcheck = false
    field.autocomplete = 'off'
    field.setAttribute('autocorrect','off')
    field.oninput = () => {
      if (!draft) return
      if (id !== 'secret') draft[id] = field.value
      if (id === 'baseURL') { $('secret').value = ''; forget = false }
      if (id === 'secret' && field.value) forget = false
      update()
    }
  }
  $('api').onchange = () => {
    const choice = $('api').value
    const wasRouter = apiChoice(draft) === 'tokrouter'
    const preset = wasRouter || !draft.baseURL || (draft.api !== 'chat' && draft.baseURL === protocol[draft.api][0])
    if (choice === 'tokrouter') {
      draft.api = 'openai'
      $('baseURL').value = tokrouter.baseURL
      if (!routerModel(draft.model)) $('model').value = draft.model = tokrouter.model
      draft.selectedLevel = null
      levels()
    } else {
      draft.api = choice
      if (wasRouter && draft.model === tokrouter.model) $('model').value = draft.model = ''
      if (preset) $('baseURL').value = choice === 'chat' ? '' : protocol[choice][0]
    }
    $('baseURL').oninput()
  }
  $('official').onclick = () => { $('baseURL').value = protocol[draft.api][0]; $('baseURL').oninput() }
  $('add').onclick = () => pick('new')
  $('rename').onclick = () => {
    $('alias').hidden = !$('alias').hidden
    if (!$('alias').hidden) {
      document.querySelector('.scroll').scrollTop = 0
      $('name').focus()
      $('name').select()
    }
  }
  $('speech-link').onclick = () => pick('speech')
  $('forget').onclick = () => {
    forget = !forget
    if (speech() && forget) cloud = false
    update()
  }
  for (const btn of document.querySelectorAll('[data-cloud]')) {
    btn.onclick = () => {
      cloud = btn.dataset.cloud === 'true'
      if (!cloud) $('secret').value = ''
      else forget = false
      update()
    }
  }
  for (const id of ['image','ocr']) $(id).onclick = () => { draft.usesOCR = id === 'ocr'; update() }
  $('manage').onclick = () => editLevels($('editor').hidden)
  $('level-add').onclick = () => {
    editLevels(true)
    const level = {id:uuid(),label:'',value:''}
    draft.levels.push(level)
    if (draft.levels.length === 1) draft.selectedLevel = level.id
    levels()
    update()
    $('levels').lastChild.children[1].focus()
    $('levels').lastChild.scrollIntoView({block:'nearest'})
  }
  $('effort').onchange = () => {
    if ($('effort').value === 'add') return $('level-add').click()
    draft.selectedLevel = $('effort').value || null
    levels()
    update()
  }
  $('delete').onclick = () => commit(false,true)
  $('cancel').onclick = close
  $('only-save').onclick = () => commit(false)
  $('save').onclick = () => commit()
  $('models').addEventListener('keydown', event => {
    if (event.isComposing) return
    const shortcut = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's'
    if (shortcut || (event.key === 'Enter' && event.target.matches('input:not([type=radio])'))) {
      event.preventDefault()
      $('save').click()
    }
  })
  return {present,clear,close}
}
