"""Windows native worker. Only receives actions over the parent process's private stdin."""
import base64
import ctypes as c
from ctypes import wintypes as w
import io
import math
import os
import secrets
from pathlib import Path
import threading
import time

from PIL import ImageGrab, Image

user = c.WinDLL("user32", use_last_error=True)
kernel = c.WinDLL("kernel32", use_last_error=True)
# Use a nonzero per-process marker for every SendInput event, including releases.
INPUT_MARKER = secrets.randbits(31) | 0x80000000
# All UI and coordinate conversions use physical screen pixels, including negative origins.
user.SetProcessDpiAwarenessContext(c.c_void_p(-4))
user.GetForegroundWindow.restype = w.HWND
user.MonitorFromWindow.argtypes = [w.HWND, w.DWORD]
user.MonitorFromWindow.restype = w.HMONITOR
user.GetWindowThreadProcessId.argtypes = [w.HWND, c.POINTER(w.DWORD)]
kernel.OpenProcess.restype = w.HANDLE
kernel.QueryFullProcessImageNameW.argtypes = [w.HANDLE,w.DWORD,w.LPWSTR,c.POINTER(w.DWORD)]
kernel.CloseHandle.argtypes = [w.HANDLE]


class Monitor(c.Structure):
    _fields_ = [('size',w.DWORD), ('bounds',w.RECT), ('work',w.RECT), ('flags',w.DWORD)]


user.GetMonitorInfoW.argtypes = [w.HMONITOR, c.POINTER(Monitor)]
MONITORPROC = c.WINFUNCTYPE(w.BOOL, w.HMONITOR, w.HDC, c.POINTER(w.RECT), w.LPARAM)


def bounds(monitor,work=False):
    info = Monitor(c.sizeof(Monitor))
    if not user.GetMonitorInfoW(monitor,c.byref(info)):
        raise ValueError('显示器已断开')
    r=info.work if work else info.bounds
    return r.left,r.top,r.right,r.bottom


def monitors():
    displays=[]
    @MONITORPROC
    def visit(monitor,dc,rect,arg):
        displays.append(monitor)
        return True
    if not user.EnumDisplayMonitors(None,None,visit,0) or not displays:
        raise ValueError('没有可用的显示器')
    return [(m,bounds(m)) for m in displays]


def target():
    hwnd = user.GetForegroundWindow()
    pid = w.DWORD()
    if not hwnd or not user.GetWindowThreadProcessId(hwnd, c.byref(pid)) or pid.value in (os.getpid(),os.getppid()):
        raise ValueError('请先切换到要操作的窗口')
    monitor = user.MonitorFromWindow(hwnd,2)
    return hwnd,pid.value,monitor,bounds(monitor)


def app_name(pid):
    process=kernel.OpenProcess(0x1000,False,pid)
    if process:
        try:
            buf=c.create_unicode_buffer(32768)
            n=w.DWORD(len(buf))
            if kernel.QueryFullProcessImageNameW(process,0,buf,c.byref(n)):
                return Path(buf.value).stem
        finally:
            kernel.CloseHandle(process)
    return 'Windows'


def front():
    _,pid,_,_=target()
    return dict(pid=pid,app=app_name(pid))


def workspace():
    # IVirtualDesktopManager is optional. Keep unknown membership distinct from false.
    from uuid import UUID
    ole = c.WinDLL('ole32')
    manager = c.c_void_p()
    initialized = ole.CoInitializeEx(None, 2) >= 0
    windows = []
    release = query = None
    try:
        clsid = UUID('AA509086-5CA9-4C25-8F95-589D3C07B48A').bytes_le
        iid = UUID('A5CD92FF-29BE-454C-8D04-D82879FB3F1B').bytes_le
        if ole.CoCreateInstance(clsid, None, 1, iid, c.byref(manager)) == 0:
            methods = c.cast(manager, c.POINTER(c.POINTER(c.c_void_p))).contents
            release = c.WINFUNCTYPE(w.ULONG, c.c_void_p)(methods[2])
            query = c.WINFUNCTYPE(c.c_long, c.c_void_p, w.HWND, c.POINTER(w.BOOL))(methods[3])
        user.IsWindowVisible.argtypes = [w.HWND]
        user.IsIconic.argtypes = [w.HWND]
        user.GetWindowTextW.argtypes = [w.HWND, w.LPWSTR, c.c_int]
        names = {}

        @c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
        def visit(hwnd, _):
            pid = w.DWORD()
            if not user.IsWindowVisible(hwnd) or not user.GetWindowThreadProcessId(hwnd, c.byref(pid)):
                return True
            if pid.value in (os.getpid(), os.getppid()):
                return True
            title = c.create_unicode_buffer(128)
            if not user.GetWindowTextW(hwnd, title, len(title)):
                return True
            if pid.value not in names:
                names[pid.value] = app_name(pid.value)
            item = dict(app=names[pid.value], pid=pid.value, title=title.value,
                        minimized=bool(user.IsIconic(hwnd)))
            current = w.BOOL()
            if query and query(manager, hwnd, c.byref(current)) == 0:
                item['currentDesktop'] = bool(current.value)
            windows.append(item)
            return len(windows) < 96

        user.EnumWindows(visit, 0)
        return windows
    finally:
        if release:
            release(manager)
        if initialized:
            ole.CoUninitialize()


def frame(preview):
    initial=target()
    hwnd,pid,monitor,rect=initial
    x,y,r,b=rect
    im=ImageGrab.grab(bbox=rect,all_screens=True)
    seq=time.monotonic_ns()
    at=int(time.time()*1000)
    size=672 if preview else 1920
    im.thumbnail((size,size), Image.Resampling.BILINEAR)
    out=io.BytesIO()
    im.save(out,format='JPEG',quality=75 if preview else 88)
    inventory=workspace()
    if initial!=target():
        raise ValueError('截图过程中前台已切换')
    result=dict(app=app_name(pid),pid=pid,workspace=inventory,displayID=monitor,token=str(initial),seq=seq,at=at,
                width=im.width,height=im.height,jpeg=base64.b64encode(out.getvalue()).decode())
    pt=w.POINT()
    if user.GetCursorPos(c.byref(pt)) and x<=pt.x<r and y<=pt.y<b:
        result['cursor']=dict(x=(pt.x-x)*im.width//(r-x),y=(pt.y-y)*im.height//(b-y))
    return result,initial


async def screen_text(encoded):
    from winrt.windows.graphics.imaging import BitmapDecoder
    from winrt.windows.media.ocr import OcrEngine
    from winrt.windows.storage.streams import InMemoryRandomAccessStream,DataWriter
    engine=OcrEngine.try_create_from_user_profile_languages()
    if not engine:
        raise ValueError('请在 Windows 语言设置中安装 OCR 语言包，或改用直接发图。')
    stream=InMemoryRandomAccessStream()
    writer=DataWriter(stream)
    writer.write_bytes(base64.b64decode(encoded))
    await writer.store_async()
    writer.detach_stream()
    stream.seek(0)
    decoder=await BitmapDecoder.create_async(stream)
    bitmap=await decoder.get_software_bitmap_async()
    result=await engine.recognize_async(bitmap)
    items=[]
    remaining=12000
    for line in result.lines:
        rects=[word.bounding_rect for word in line.words]
        text=line.text.strip()[:180]
        if not rects or not text:
            continue
        remaining-=len(text.encode())
        if remaining<0 or len(items)>=192:
            break
        x=int(min(r.x for r in rects))
        y=int(min(r.y for r in rects))
        right=math.ceil(max(r.x+r.width for r in rects))
        bottom=math.ceil(max(r.y+r.height for r in rects))
        items.append(dict(text=text,rect=[x,y,right-x,bottom-y]))
    return dict(items=items)


class Mouse(c.Structure):
    _fields_=[('x',w.LONG),('y',w.LONG),('data',w.DWORD),('flags',w.DWORD),('time',w.DWORD),('extra',c.c_size_t)]


class Key(c.Structure):
    _fields_=[('vk',w.WORD),('scan',w.WORD),('flags',w.DWORD),('time',w.DWORD),('extra',c.c_size_t)]


class Data(c.Union):
    _fields_=[('mouse',Mouse),('key',Key)]


class Input(c.Structure):
    _fields_=[('type',w.DWORD),('data',Data)]


assert c.sizeof(Input)==40
user.SendInput.argtypes=[w.UINT,c.POINTER(Input),c.c_int]
MODS={'ctrl':17,'control':17,'cmd':17,'command':17,'option':18,'alt':18,'shift':16,'win':91,'meta':91}
KEYS=dict(enter=13,space=32,esc=27,escape=27,backspace=8,delete=46,forwarddelete=46,tab=9,
          left=37,up=38,right=39,down=40,home=36,end=35,pageup=33,pagedown=34,insert=45,
          win=91,plus=187,**{'return':13})
KEYS.update({'f'+str(i):111+i for i in range(1,25)})


def chord(value):
    chord=value.lower().replace(' ','')
    if chord.endswith('++') or chord=='+':
        chord=chord[:-1]+'plus'
    *mods,key=chord.split('+')
    codes=[MODS[m] for m in mods]
    if key in KEYS:
        code=KEYS[key]
        if key=='plus':
            codes.append(16)
    elif len(key)==1 and key.isascii():
        mapped=user.VkKeyScanW(ord(key)) & 0xffff
        if mapped==0xffff:
            raise ValueError('不支持这个快捷键')
        code=mapped & 255
        for mask,vk in ((256,16),(512,17),(1024,18)):
            if mapped & mask:
                codes.append(vk)
    else:
        raise ValueError('不支持这个快捷键')
    return list(dict.fromkeys(codes+[code]))


def panel_position(x,y,area,frame):
    # A long report may occupy more than half of a scaled display's height.
    # In that case moving vertically cannot uncover a target near the center.
    left,top,right,bottom=area
    px,py,width,height=frame
    x0,x1=left,right-width
    y0,y1=top,bottom-height
    if x1>=x0 and y1>=y0:
        cx,cy=min(x1,max(x0,px)),min(y1,max(y0,py))
        choices=[(x0,cy),(x1,cy),(cx,y0),(cx,y1)]
        safe=[(u,v) for u,v in choices if not (u-2<=x<=u+width+2 and v-2<=y<=v+height+2)]
        if safe:
            return min(safe,key=lambda p: abs(p[0]-px)+abs(p[1]-py))
    raise ValueError('请收起 Terra 回复或将面板拖离目标位置')


def clear_panel(x,y,monitor):
    # The non-activating HUD can still receive clicks. Move it to the opposite
    # screen edge if it covers the exact target and keep the stop button visible.
    panel=w.HWND(int(os.getenv('TERRA_PANEL_HANDLE','0')))
    r=w.RECT()
    if not panel or not user.GetWindowRect(panel,c.byref(r)):
        return
    if r.left-2<=x<=r.right+2 and r.top-2<=y<=r.bottom+2:
        frame=(r.left,r.top,r.right-r.left,r.bottom-r.top)
        u,v=panel_position(x,y,bounds(monitor,work=True),frame)
        if not user.SetWindowPos(panel,None,u,v,0,0,0x15):
            raise ValueError('无法移动控制面板')
        time.sleep(.03)


def gesture(req,expected,cancel):
    action=req['action']
    op=action['op']
    events=0
    pace=max(1,min(5,float(req.get('inputPace',1))))
    def check():
        if cancel.is_set() or target()!=expected:
            raise ValueError('操作已取消或前台窗口已切换')
    def post(*actions):
        nonlocal events
        for event in actions:
            if event.type == 0:
                event.data.mouse.extra = INPUT_MARKER
            else:
                event.data.key.extra = INPUT_MARKER
        n=user.SendInput(len(actions),(Input*len(actions))(*actions),c.sizeof(Input))
        events+=n
        if n!=len(actions):
            raise ValueError('Windows 未允许输入，请检查目标应用的权限。')
    def key(vk,up=False,unit=0):
        flags=2 if up else 0
        if not vk: flags|=4
        elif 33<=vk<=46 or vk==91: flags|=1
        return Input(1,Data(key=Key(vk,unit,flags)))
    def mouse(flags,data=0):
        return Input(0,Data(mouse=Mouse(0,0,data,flags)))
    def point(x,y):
        w0,h0=req['width'],req['height']
        if not (type(x)==type(y)==int and 0<=x<w0 and 0<=y<h0):
            raise ValueError('目标位置超出截图范围')
        l,t,r,b=expected[3]
        return (l+x*(r-l)//w0,t+y*(b-t)//h0)
    def move(x,y):
        check()
        clear_panel(x,y,expected[2])
        check()
        left,top,width,height=[user.GetSystemMetrics(i) for i in (76,77,78,79)]
        post(Input(0,Data(mouse=Mouse(round((x-left)*65535/(width-1)),round((y-top)*65535/(height-1)),0,0xc001))))
    try:
        if not expected or req['pid']!=expected[1] or req['displayID']!=expected[2]:
            raise ValueError('需要重新获取画面')
        check()
        if op=='key':
            keys=chord(action['key'])
            post(*[key(v) for v in keys],*[key(v,True) for v in reversed(keys)])
        elif op=='type':
            for ch in action['text']:
                check()
                data=ch.encode('utf-16-le')
                post(*(key(0,up,int.from_bytes(data[i:i+2],'little')) for i in range(0,len(data),2) for up in (False,True)))
        elif op=='drag':
            points=[point(*p) for p in action['points']]
            if len(points)<2:
                raise ValueError('需要完整的拖动轨迹')
            move(*points[0])
            check()
            post(mouse(2))
            try:
                for (x,y),(x2,y2) in zip(points,points[1:]):
                    steps=max(1,math.ceil(math.hypot(x2-x,y2-y)/6))
                    for i in range(1,steps+1):
                        cancel.wait(.008*pace)
                        move(x+(x2-x)*i/steps,y+(y2-y)*i/steps)
                    cancel.wait(.018*pace)
            finally:
                post(mouse(4))
        elif op in ('move','click','double','right','scroll'):
            move(*point(action['x'],action['y']))
            cancel.wait(.024*pace)
            check()
            if op=='scroll':
                for flag,delta in ((0x800,-action['dy']),(0x1000,action['dx'])):
                    if delta:
                        post(mouse(flag,delta))
            elif op!='move':
                for i in range(2 if op=='double' else 1):
                    if i:
                        cancel.wait(.06)
                        check()
                    post(mouse(8),mouse(16)) if op=='right' else post(mouse(2),mouse(4))
        else:
            raise ValueError('无法识别操作')
        return dict(ok=True,posted=True,events=events)
    except Exception as e:
        if events:
            return dict(ok=False,posted=True,events=events,reason=str(e))
        raise
