"""User-local, atomic model library. The entire document is sealed by Windows DPAPI."""
import ctypes as c
import json
import os
import re
import tempfile
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

SUFFIX = {'chat': '/chat/completions', 'openai': '/responses',
          'deepseek': '/chat/completions', 'anthropic': '/messages'}


class Blob(c.Structure):
    _fields_ = [('length', c.c_uint32), ('data', c.c_void_p)]


def dpapi(data, seal):
    source = c.create_string_buffer(data)
    blob = Blob(len(data), c.addressof(source))
    result = Blob()
    fn = c.windll.crypt32.CryptProtectData if seal else c.windll.crypt32.CryptUnprotectData
    if not fn(c.byref(blob), None, None, None, None, 1, c.byref(result)):
        raise ValueError('Windows 无法保护或读取本机模型配置，请使用原来的用户账户。')
    try:
        return c.string_at(result.data, result.length)
    finally:
        c.memset(result.data, 0, result.length)
        c.windll.kernel32.LocalFree(c.c_void_p(result.data))


def validate(e):
    UUID(e['id'])
    for field in ('baseURL', 'name', 'model'):
        e[field] = e[field].strip()
    if not re.fullmatch(r'[\w./+@:-]{1,256}', e['model']) or e['model'].startswith('sk-') or '://' in e['model']:
        raise ValueError('请检查模型 ID。')
    if len(e['name']) > 80 or e['name'].startswith('sk-') or '\n' in e['name']:
        raise ValueError('请检查显示名称。')
    url = e['baseURL']
    u = urlsplit(url)
    local = u.hostname in ('localhost', '127.0.0.1', '::1')
    if (len(url)>2048 or not u.hostname or u.username is not None or u.port == 0
            or not (u.scheme == 'https' or (local and u.scheme == 'http'))
            or any(ch.isspace() or ch in '\\?#' or ord(ch) < 32 for ch in url)):
        raise ValueError('请使用 HTTPS 地址，本机服务可用 HTTP。')
    suffix = SUFFIX[e['api']]
    if u.path.rstrip('/').endswith(tuple(SUFFIX.values())) and not u.path.rstrip('/').endswith(suffix):
        raise ValueError('接口路径与所选协议不匹配。')
    levels = []
    for item in e['levels']:
        UUID(item['id'])
        label, value = item['label'].strip(), item['value'].strip()
        if len(label) > 32 or label.startswith("sk-") or value.startswith("sk-") or not re.fullmatch(r'[A-Za-z0-9_.-]{1,64}', value) or any(
                x['value'] == value or x['id'] == item['id'] for x in levels):
            raise ValueError('请检查推理档位的名称和接口值。')
        levels.append(dict(id=item['id'], label=label or value, value=value))
    e['levels'] = levels
    if e.get('selectedLevel') and not any(x['id']==e['selectedLevel'] for x in levels):
        raise ValueError('请选择有效的推理档位。')
    return local


def endpoint(e):
    base, suffix = e['baseURL'].rstrip('/'), SUFFIX[e['api']]
    return e['api'], base if base.endswith(suffix) else base + suffix


class Library:
    def __init__(self, root, protect=dpapi):
        self.path = Path(root) / 'library.dpapi'
        self.protect = protect

    def read(self):
        if not self.path.exists():
            return dict(entries=[], active=None, cloudSpeech=False, speechKey='', keys={})
        return json.loads(self.protect(self.path.read_bytes(), False))

    def commit(self, doc):
        buf = self.protect(json.dumps(doc, ensure_ascii=False).encode(), True)
        with tempfile.NamedTemporaryFile(dir=self.path.parent, delete=False) as f:
            f.write(buf)
            f.flush()
            os.fsync(f.fileno())
        try:
            os.replace(f.name, self.path)
        finally:
            Path(f.name).unlink(missing_ok=True)

    def settings(self, req):
        data = self.read()
        op, key = req['op'], req.get('replacement', '').strip()
        if not re.fullmatch(r'[!-~]{0,4096}', key):
            raise ValueError('请检查密钥中是否有空格或换行。')
        if op == 'save':
            raw = req['entry']
            item = {k: raw.get(k) for k in ('id','name','model','api','baseURL','levels','selectedLevel')}
            item['usesOCR'] = raw.get('usesOCR') is True
            local = validate(item)
            uid = item['id']
            old = next((v for v in data['entries'] if v['id'] == uid), None)
            if not key and not req.get('forget') and old and endpoint(old) == endpoint(item):
                key = data['keys'].get(uid,'')
            if not (local or key):
                raise ValueError('请为这个接口填写 API 密钥。')
            item['hasKey'] = bool(key)
            data['keys'][uid] = key
            if old:
                data['entries'][data['entries'].index(old)] = item
            else:
                data['entries'].append(item)
            if req.get('activate') or not data['active']:
                data['active'] = uid
        elif op == 'speech':
            if req.get('forget'):
                data['speechKey'] = ''
            data['cloudSpeech'] = req['cloud'] is True
            if data['cloudSpeech']:
                data['speechKey'] = key or data['speechKey']
                if not data['speechKey']:
                    raise ValueError('请填写火山引擎语音密钥。')
        elif op == 'remove':
            uid = req['id']
            data['entries'] = [v for v in data['entries'] if v['id'] != uid]
            data['keys'].pop(uid,None)
            if data['active'] == uid:
                data['active'] = None
        elif op != 'load':
            raise ValueError('无效的设置操作。')
        if op != 'load':
            self.commit(data)
        return dict(entries=data['entries'], active=data['active'], cloudSpeech=data['cloudSpeech'],
                    hasSpeechKey=bool(data['speechKey']))

    def profile(self):
        data = self.read()
        item = next((x for x in data['entries'] if x['id'] == data['active']), None)
        if not item:
            raise ValueError('请先添加并启用一个模型。')
        local = validate(item)
        key = data['keys'].get(item['id'],'')
        if not key and not local:
            raise ValueError('模型密钥不可用，请重新填写。')
        result = dict(provider=item['api'], baseUrl=item['baseURL'], model=item['model'], apiKey=key,
                      screenInput='ocr' if item['usesOCR'] else 'image', sendEffort=bool(item['selectedLevel']))
        for level in item['levels']:
            if level['id']==item['selectedLevel']:
                result['effort']=level['value']
        if data['cloudSpeech']:
            result['volcKey']=data['speechKey']
        return result
