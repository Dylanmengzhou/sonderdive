"""Compare the same synthetic PCM with and without local prefix previews."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess
import sys
import threading
import time

from benchmark import synthesize

HERE = Path(__file__).resolve().parent
# The first clause is the target prefix measured offline, not input to ASR.
CASES = [
    ('打开计算器', ''),
    ('确认执行', ''),
    ('停止', ''),
    ('启动日历', '，检查星期五的会议安排'),
    ('切换到访达', '，再把这个文件夹按照时间排序'),
    ('打开地图', '，帮我查一下最近的地铁站在哪里'),
    ('帮我把这段文字', '复制到新的空白文档里面'),
]


def generate():
    audio = bytearray(32000)
    spans = []
    with ThreadPoolExecutor(max_workers=3) as pool:
        for clip in pool.map(synthesize, [a + b for a, b in CASES]):
            begin = len(audio) / 32
            audio.extend(clip)
            spans.append((begin, len(audio) / 32))
            audio.extend(bytes(32000))
    return audio, spans


def replay(pcm, preview):
    args = [sys.executable, '-B', str(HERE / 'asr.py')]
    if not preview:
        args.append('--no-preview')
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
        assert json.loads(child.stdout.readline())['event'] == 'ready'
        start = time.monotonic()

        def send():
            for i in range(0, len(pcm), 640):
                block = pcm[i:i + 640]
                due = start + (i + len(block)) / 32000
                time.sleep(max(0, due - time.monotonic()))
                child.stdin.write(block)
                child.stdin.flush()
            child.stdin.close()

        thread = threading.Thread(target=send)
        thread.start()
        groups = []
        for raw in child.stdout:
            at = round((time.monotonic() - start) * 1000)
            event = json.loads(raw)
            if event['event'] == 'onset':
                groups.append([])
            groups[-1].append((at, event))
        thread.join()
        assert child.wait() == 0
    assert len(groups) == len(CASES)
    for group in groups:
        events = [e for _, e in group]
        assert events[0]['audioMs'] == 0 and not events[0]['flushing']
        assert events[-1]['event'] == 'final' and events[-1]['flushing']
        assert sum(bool(e.get('speculative')) for e in events) <= 1
        assert all(e['audioMs'] <= f['audioMs'] for e, f in zip(events, events[1:]))
        assert all(e['audioMs'] == events[-1]['audioMs'] for e in events if e['flushing'])
        assert all(not e['flushing'] for e in events if e.get('speculative'))
    return groups


def primary(group):
    return [event for _, event in group if not event.get('speculative')]


def first(group, target):
    return next((at for at, event in group if event.get('text', '').startswith(target)), None)


def compare():
    pcm, spans = generate()
    print('Real-time 20ms PCM playback. Comparing baseline and preview.', flush=True)
    baseline = replay(pcm, False)
    enhanced = replay(pcm, True)
    for (target, _), (begin, end), old, new in zip(CASES, spans, baseline, enhanced):
        # Strict equality includes the entire original stream, all main partials,
        # endpoint timing on the audio clock, and the unmodified final command.
        assert primary(old) == primary(new)
        before, after = first(old, target), first(new, target)
        final = new[-1][1]['text']
        preview = next((e['text'] for _, e in new if e.get('speculative')), None)
        print(json.dumps(dict(
            target=target,
            final=final,
            preview=preview,
            previewMatches=final.startswith(preview) if preview else None,
            baselinePrefixMs=round(before-begin) if before else None,
            prefixMs=round(after-begin) if after else None,
            leadMs=before-after if before and after else None,
            beforeWavEndMs=round(end-after) if after else None,
            baselineFinalLagMs=round(old[-1][0]-end),
            finalLagMs=round(new[-1][0]-end),
        ), ensure_ascii=False))
    print('PASS: primary partials, final text and audio timestamps identical')


if __name__ == '__main__':
    compare()
