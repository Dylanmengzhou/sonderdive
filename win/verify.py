"""Smoke-test the packaged Python environment without using live inputs or a user's settings."""
from pathlib import Path
from tempfile import TemporaryDirectory
import time
import threading
from unittest.mock import patch
from uuid import uuid4

import desktop
import media
from desktop import chord
from settings import Library
from winrt.windows.graphics.imaging import BitmapDecoder
from winrt.windows.media.ocr import OcrEngine
from winrt.windows.storage.streams import DataWriter, InMemoryRandomAccessStream


def verify_library(root):
    library = Library(root)
    key = uuid4().hex
    entry = dict(id=str(uuid4()), name='测试', model='test-model', api='openai',
                 baseURL='https://test.invalid/v1', levels=[], usesOCR=False)
    library.settings(dict(op='save', entry=entry, activate=True, replacement=key))
    assert key.encode() not in library.path.read_bytes()
    assert key not in str(library.settings(dict(op='load')))
    assert library.profile()['apiKey'] == key
    entry['baseURL'] = 'https://other.invalid/v1'
    try:
        library.settings(dict(op='save', entry=entry, replacement=''))
    except ValueError:
        pass
    else:
        raise AssertionError('Key reuse after endpoint change')
    assert library.profile()['baseUrl'] == 'https://test.invalid/v1'
    assert not library.settings(dict(op='remove', id=entry['id']))['entries']


def verify_input_marker():
    for left in [0,-1366]:
        area=(left,0,left+1366,720)
        u,v=desktop.panel_position(left+683,360,area,(left+381,8,604,690))
        assert left<=u<=left+762 and 0<=v<=30 and not u<=left+683<=u+604

    expected = (1, 2, 3, (0, 0, 1600, 900))
    events = []

    def mock_input(count, items, size):
        for i in range(count):
            event = items[i]
            body = event.data.mouse if event.type == 0 else event.data.key
            assert body.extra == desktop.INPUT_MARKER != 0
            events.append(event.type)
        return count

    with patch.object(desktop, 'target', return_value=expected), \
            patch.object(desktop, 'clear_panel'), \
            patch.object(desktop.user, 'GetSystemMetrics', side_effect=lambda i: expected[3][i-76]), \
            patch.object(desktop.user, 'SendInput', mock_input):
        for action in [dict(op='click',x=30,y=60), dict(op='scroll',x=5,y=5,dx=0,dy=120),
                       dict(op='key',key='esc'), dict(op='type',text='测试'),
                       dict(op='drag',points=[[0,0],[4,4]])]:
            result = desktop.gesture(dict(action=action,pid=2,displayID=3,width=1600,height=900),
                                     expected, threading.Event())
            assert result['ok'], result
    assert {0, 1} == set(events)


def verify_recorder(root, retry=False):
    # Replace the entire capture input with generated frames. Keep the actual
    # process lifetime, scale filter, encoding and finalization paths.
    popen = media.subprocess.Popen
    methods = []

    def synthetic(args, **options):
        graph = args[args.index('-filter_complex') + 1]
        assert 'gdigrab' not in args
        source, filters = graph.split(',hwdownload,')
        methods.append(source.split('=')[0])
        if retry and len(methods) == 1:
            return popen([args[0], '-version'], **options)
        generated = ['-f', 'lavfi', '-re', '-i', 'testsrc2=s=2120x1200:r=12']
        return popen([args[0], *generated, '-filter_complex', '[0:v]'+filters,
                      *args[args.index('-an'):]], **options)

    errors = []
    recorder = media.Recorder(lambda **event: errors.append(event))
    with patch.object(media, 'monitors', return_value=[(6, (0, 0, 2120, 1200))]), \
            patch.object(media.subprocess, 'Popen', synthetic):
        display = recorder.start(root)['displays'][0]
        try:
            time.sleep(1)
        finally:
            recorder.stop()
    assert not errors, errors
    assert methods == (['gfxcapture', 'ddagrab'] if retry else ['gfxcapture'])
    assert display['capture'] == methods[-1]
    assert (root / 'display-1.mp4').stat().st_size > 1000


if __name__ == '__main__':
    assert chord('ctrl+v') == [17, 86]
    verify_input_marker()
    assert all((BitmapDecoder, OcrEngine, DataWriter, InMemoryRandomAccessStream))
    with TemporaryDirectory(prefix='Terra 测试 ') as directory:
        verify_library(Path(directory))
        verify_recorder(Path(directory))
    with TemporaryDirectory(prefix='Terra retry ') as directory:
        verify_recorder(Path(directory), retry=True)
    print('Settings, WinRT, input markers, synthetic capture and fallback passed')
