"""Windows microphone and screen recording. No capture until explicit start."""
import base64
import ctypes as c
from ctypes import wintypes as w
import os
from pathlib import Path
import subprocess
import threading
import time

from desktop import kernel, monitors

winmm=c.WinDLL('winmm')
HANDLE=w.HANDLE
winmm.waveInOpen.argtypes=[c.POINTER(HANDLE),w.UINT,c.c_void_p,c.c_size_t,c.c_size_t,w.DWORD]


class Format(c.Structure):
    _pack_=1
    _fields_=[('tag',w.WORD),('channels',w.WORD),('rate',w.DWORD),('bytes',w.DWORD),
              ('align',w.WORD),('bits',w.WORD),('extra',w.WORD)]


class Header(c.Structure):
    _fields_=[('data',c.c_void_p),('length',w.DWORD),('received',w.DWORD),('user',c.c_size_t),
              ('flags',w.DWORD),('loops',w.DWORD),('next',c.c_void_p),('reserved',c.c_size_t)]


def check(result):
    if result:
        raise ValueError('麦克风不可用，请检查 Windows 麦克风隐私设置和默认输入设备。')


def open_device():
    handle=HANDLE()
    fmt=Format(1,1,16000,32000,2,16,0)
    check(winmm.waveInOpen(c.byref(handle),0xffffffff,c.byref(fmt),0,0,0))
    return handle


class Microphone:
    def __init__(self,emit):
        self.emit=emit
        self.thread=None
        self.stop_event=threading.Event()

    def stop(self):
        self.stop_event.set()
        if self.thread:
            self.thread.join(3)
            if self.thread.is_alive():
                raise ValueError('麦克风未能正常关闭')
            self.thread=None

    def start(self):
        self.stop()
        self.stop_event.clear()
        handle=open_device()
        buffers=[c.create_string_buffer(2048) for _ in range(10)]
        headers=[]
        def call(fn,h):
            check(fn(handle,c.byref(h),c.sizeof(h)))
        def close():
            winmm.waveInReset(handle)
            for header in headers:
                winmm.waveInUnprepareHeader(handle,c.byref(header),c.sizeof(header))
            winmm.waveInClose(handle)
        try:
            for buf in buffers:
                h=Header(c.addressof(buf),len(buf))
                call(winmm.waveInPrepareHeader,h)
                headers.append(h)
                call(winmm.waveInAddBuffer,h)
            check(winmm.waveInStart(handle))
        except Exception:
            close()
            raise
        def pump():
            last=time.monotonic()
            index=0
            try:
                while not self.stop_event.is_set():
                    h=headers[index]
                    if not h.flags & 1:  # WHDR_DONE
                        if time.monotonic()-last>5:
                            raise ValueError('麦克风长时间没有返回音频')
                        self.stop_event.wait(.005)
                        continue
                    if h.received:
                        last=time.monotonic()
                        self.emit(event='pcm',data=base64.b64encode(buffers[index].raw[:h.received]).decode())
                    h.received=0
                    call(winmm.waveInAddBuffer,h)
                    index=(index+1)%len(headers)
            except Exception:
                self.emit(event='micError',message='麦克风中断，请检查录音设备。')
            finally:
                close()
        self.thread=threading.Thread(target=pump,daemon=True)
        self.thread.start()


def bind_lifetime():
    # Prevent orphan recorders on an unexpected controller exit.
    kernel.CreateJobObjectW.restype=HANDLE
    job=HANDLE(kernel.CreateJobObjectW(None,None))
    # JOBOBJECT_EXTENDED_LIMIT_INFORMATION on x64. LimitFlags is at offset 16.
    info=(c.c_ubyte*144)()
    w.DWORD.from_buffer(info,16).value=0x2000
    if not job or not kernel.SetInformationJobObject(job,9,c.byref(info),c.sizeof(info)) or not kernel.AssignProcessToJobObject(job,HANDLE(-1)):
        raise ValueError('无法绑定录制进程生命周期')
    return job


def capture_args(monitor, width, method):
    # gdigrab uses CAPTUREBLT even with draw_mouse disabled. On some display
    # drivers that makes the physical pointer flicker on every frame.
    if method == 'gfxcapture':
        source = f'gfxcapture=hmonitor={monitor}:capture_cursor=1:max_framerate=12'
    elif method == 'ddagrab':
        # DXGI outputs and EnumDisplayMonitors are not in the same order.
        # Only use this fallback for a single display.
        source = 'ddagrab=output_idx=0:draw_mouse=1:framerate=12'
    else:
        raise ValueError('不支持的录屏方式')
    graph = f'{source},hwdownload,format=bgra,scale={min(1920,width)}:-2,format=yuv420p'
    return ['-filter_complex', graph, '-an', '-r', '12', '-fps_mode', 'cfr']


class Recorder:
    def __init__(self,emit):
        self.emit=emit
        self.tracks=[]
        self.active=False
        self.job=None

    def start(self,directory):
        if self.active:
            raise ValueError('已有录制正在进行')
        if not self.job:
            self.job=bind_lifetime()
        ffmpeg=next((Path(__file__).parent/'imageio_ffmpeg/binaries').glob('ffmpeg*.exe'))
        displays=[]
        try:
            screens=monitors()
            for i,(monitor,(x,y,r,b)) in enumerate(screens):
                width,height=(r-x)//2*2,(b-y)//2*2
                name=f'display-{i+1}.mp4'
                methods=('gfxcapture','ddagrab') if len(screens)==1 else ('gfxcapture',)
                for method in methods:
                    args=[str(ffmpeg),'-hide_banner','-loglevel','error',
                          *capture_args(monitor,width,method),
                          '-c:v','libx264','-preset','ultrafast','-crf','25','-movflags','+faststart','-n',name]
                    started=int(time.time()*1000)
                    proc=subprocess.Popen(args,cwd=directory,creationflags=subprocess.CREATE_NO_WINDOW,
                                          stdin=subprocess.PIPE,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
                    try:
                        proc.wait(timeout=.55)
                    except subprocess.TimeoutExpired:
                        self.tracks.append(proc)
                        displays.append(dict(id=monitor,filename=name,width=width,height=height,
                                             startedAt=started,capture=method))
                        break
                    proc.stdin.close()
                    # The recording directory is new. Never overwrite an existing video.
                    if (directory/name).exists():
                        name=f'display-{i+1}-retry.mp4'
                else:
                    raise ValueError('无法启动 Windows 图形捕获，请检查显示器、显卡驱动和磁盘空间。')
            if not self.tracks:
                raise ValueError('没有可用的显示器')
            self.active=True
            def watch(process):
                process.wait()
                if self.active and process in self.tracks:
                    self.emit(event='recordError',message='录屏意外停止，已暂停聆听。')
            for p in self.tracks:
                threading.Thread(target=watch,args=(p,),daemon=True).start()
            return dict(displays=displays,startedAt=displays[0]['startedAt'])
        except Exception:
            self.stop()
            raise

    def stop(self):
        self.active=False
        tracks,self.tracks=self.tracks,[]
        for p in tracks:
            try:
                p.stdin.write(b'q\n')
                p.stdin.flush()
            except OSError:
                pass
        deadline=time.monotonic()+12
        for p in tracks:
            try:
                p.wait(timeout=max(.1,deadline-time.monotonic()))
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
            p.stdin.close()
        if any(p.returncode for p in tracks):
            raise ValueError('本次录屏没有完整保存')
        return dict(ok=True)
