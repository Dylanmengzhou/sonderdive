"""Trusted companion for the Windows desktop host. JSONL on inherited pipes only."""
import asyncio
import ctypes as c
from ctypes import wintypes as w
import json
import os
from pathlib import Path
import sys
import threading
from concurrent.futures import ThreadPoolExecutor

from desktop import INPUT_MARKER, user, frame, front, gesture, screen_text
from media import Microphone, Recorder, open_device, winmm
from settings import Library

root=Path(os.environ['LOCALAPPDATA'])/'Terra'
root.mkdir(exist_ok=True,parents=True)
library=Library(root)
lock=threading.Lock()


def emit(**fields):
    line=(json.dumps(fields,ensure_ascii=False,separators=(',',':'))+'\n').encode()
    with lock:
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()


controls = c.WinDLL(str(Path(__file__).with_name('terra-input.dll')))
controls.next_control.argtypes = [w.BOOL, c.c_size_t, w.HWND]
controls.next_control.restype = c.c_int
controls.detach_controls.argtypes = []
controls.detach_controls.restype = None


class Controller:
    def __init__(self):
        self.recorder=Recorder(emit)
        self.mic=Microphone(emit)
        self.cancel=threading.Event()
        self.closing=threading.Event()
        self.watching=threading.Event()
        self.input=ThreadPoolExecutor(1)
        self.recognition=ThreadPoolExecutor(1)
        self.ready=False
        self.current=None
        self.settings_open=False
        self.consent=root/'permissions.json'
        self.permissions={k:False for k in ('mic','screen','ax')}
        if self.consent.exists():
            try:
                saved=json.loads(self.consent.read_bytes())
                self.permissions={k:saved.get(k) is True for k in self.permissions}
            except (OSError,ValueError,AttributeError):
                pass
        self.ready=all(self.permissions.values())

    def access(self):
        return dict(enforceAll=True,**{**self.permissions,'mic':3 if self.permissions['mic'] else 0})

    def show_permissions(self,error=''):
        emit(event='access',payload=dict(show=True,error=error,windows=True,**self.permissions))

    def configure(self,name):
        key={'Privacy_Microphone':'mic','Privacy_ScreenCapture':'screen','Privacy_Accessibility':'ax'}.get(name)
        if key:
            was=self.permissions[key]
            if not was and key=='mic':
                try:
                    device=open_device()
                    winmm.waveInClose(device)
                except Exception:
                    os.startfile('ms-settings:privacy-microphone')
                    self.show_permissions('请允许桌面应用使用麦克风，并检查默认输入设备。')
                    return
            self.permissions[key]=not was
            tmp=self.consent.with_suffix('.tmp')
            tmp.write_text(json.dumps(self.permissions))
            os.replace(tmp,self.consent)
            self.ready=all(self.permissions.values())
            if not self.ready:
                self.cancel.set()
            emit(event='permission_change',**self.access())
        if self.ready and key:
            emit(event='hidePermissions')
            if not library.read().get('active'):
                self.settings_open=True
                emit(event='showModels')
        else:
            self.show_permissions()

    def action(self,name,source=None):
        if name=='toggle' and self.settings_open:
            emit(event='showModels')
            return
        if name=='toggle' and not self.ready:
            self.show_permissions()
            return
        if name=='modelsClosed':
            self.settings_open=False
            return
        if name=='permissions':
            if not self.recorder.active:
                self.show_permissions()
            return
        if name in ('toggle','stop','quit','reset','models','replay','takeover'):
            if name!='replay':
                self.cancel.set()
                self.current=None
            if name=='models':
                if self.settings_open:
                    emit(event='showModels')
                    return
                self.settings_open=True
            emit(event=name, **({'source':source} if source else {}))

    def route(self,r):
        op=r['op']
        if op=='openModels':
            self.settings_open=True
            emit(event='showModels',message=r.get('message'))
        elif op=='action':
            self.action(r['name'])
        elif op=='configure':
            self.configure(r['name'])
        elif op=='request':
            self.show_permissions()
        elif op=='permissions':
            return self.access()
        elif op=='settings':
            return dict(library=library.settings(r['request']))
        elif op=='modelProfile':
            if self.settings_open:
                raise ValueError('请先完成模型设置')
            return library.profile()
        elif op in ('cancelComputer','mute','recordStop'):
            self.cancel.set()
            if op!='cancelComputer':
                self.current=None
                self.mic.stop()
            if op=='recordStop':
                return self.recorder.stop()
        elif op=='forget':
            self.current=None
        elif not self.ready or self.settings_open:
            raise ValueError('请先完成权限和模型设置。')
        elif op=='recordStart':
            path=Path(r['directory']).resolve()
            if not path.is_relative_to((root/'recordings').resolve()) or not path.is_dir():
                raise ValueError('录制目录无效')
            self.watching.clear()
            result=self.recorder.start(path)
            if not self.watching.wait(1.5):
                self.recorder.stop()
                raise ValueError('无法启用手动接管，已暂停。')
            return result
        elif not self.recorder.active:
            raise ValueError('已暂停')
        elif op=='listen':
            try:
                self.mic.start()
            except Exception:
                self.permissions['mic']=self.ready=False
                self.consent.write_text(json.dumps(self.permissions))
                self.show_permissions('麦克风无法启动，请检查默认输入设备和系统权限。')
                raise
        elif op=='front':
            return front()
        elif op=='computerFrame':
            image,target=frame(r.get('preview',False))
            if not r.get('preview'):
                self.current=target
            return image
        elif op=='computer':
            self.cancel.set()
            self.cancel=threading.Event()
            self.input.submit(respond,r,gesture,r,self.current,self.cancel)
            return None
        elif op=='screenText':
            self.recognition.submit(respond,r,recognize,r['jpeg'])
            return None
        else:
            raise ValueError('不支持的操作')
        return dict(ok=True)

    def shortcuts(self):
        panel=int(os.environ.get('TERRA_PANEL_HANDLE','0'))
        registered=user.RegisterHotKey(None,1,0x4003,32)
        sources={3:'keyboard',4:'button',5:'wheel'}
        failed=False
        try:
            while not self.closing.is_set():
                active=self.recorder.active
                if not active:
                    failed=False
                signal=controls.next_control(active and not failed,INPUT_MARKER,panel)
                if signal<0:
                    self.cancel.set()
                    controls.detach_controls()
                    if self.watching.is_set():
                        emit(event='recordError',message='手动接管不可用，已暂停。')
                    self.watching.clear()
                    failed=True
                    self.closing.wait(.05)
                    continue
                if active and not failed:
                    self.watching.set()
                if signal==1:
                    self.action('toggle')
                elif active and self.recorder.active:
                    if signal==2:
                        self.action('stop')
                    elif signal in sources:
                        self.action('takeover',sources[signal])
        finally:
            controls.detach_controls()
            if registered:
                user.UnregisterHotKey(None,1)


def recognize(encoded):
    import winrt.runtime as runtime
    runtime.init_apartment(runtime.ApartmentType.MULTI_THREADED)
    try:
        return asyncio.run(screen_text(encoded))
    finally:
        runtime.uninit_apartment()


def respond(r,fn,*args):
    try:
        result=fn(*args)
        if result is not None and 'id' in r:
            emit(id=r['id'],**result)
    except Exception as e:
        # Never echo credentials, raw frames, request bodies or a library traceback.
        message=str(e) if type(e) is ValueError and any('\u4e00'<=ch<='\u9fff' for ch in str(e)) else 'Windows 本机操作失败，请检查配置和设备。'
        if 'id' in r:
            emit(id=r['id'],error=message)
        else:
            emit(event='fault',message=message)


def main():
    app=Controller()
    shortcuts=threading.Thread(target=app.shortcuts,daemon=True)
    shortcuts.start()
    if not app.ready:
        app.show_permissions()
    elif not library.read().get('active'):
        app.settings_open=True
        emit(event='showModels')
    try:
        for line in sys.stdin.buffer:
            r=json.loads(line)
            if r['op']=='exit':
                break
            respond(r,app.route,r)
    finally:
        app.cancel.set()
        app.closing.set()
        shortcuts.join(1)
        app.mic.stop()
        app.recorder.stop()
        app.input.shutdown(cancel_futures=True)
        app.recognition.shutdown(cancel_futures=True)


if __name__=='__main__':
    main()
