"""Replay local synthetic Chinese audio at real speed, without opening the mic."""
import io
import json
import subprocess
import sys
import tempfile
import threading
import time
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
RATE = 16000


def synthesize(text):
    with tempfile.TemporaryDirectory(dir=HERE) as tmp:
        path = str(Path(tmp) / 'test.wav')
        subprocess.run(['say', '-v', 'Tingting', '-o', path, '--data-format=LEI16@16000',
                        '--file-format=WAVE', text], check=True)
        with wave.open(path) as wav:
            assert (wav.getframerate(), wav.getsampwidth(), wav.getnchannels()) == (RATE, 2, 1)
            return wav.readframes(wav.getnframes())


if __name__ == '__main__':
    commands = ['打开计算器', '切换到下一个窗口', '停止', '向下滚动', '把这段文字复制到剪贴板']
    starts, ends = [], []
    data = bytearray(RATE * 2)
    for command in commands:
        starts.append(len(data) / (2 * RATE))
        data.extend(synthesize(command))
        ends.append(len(data) / (2 * RATE))
        data.extend(bytes(RATE * 3))
    source = io.BytesIO(data)
    launched = time.monotonic()
    with subprocess.Popen([sys.executable, str(HERE / 'asr.py')], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE) as process:
        assert json.loads(process.stdout.readline())['event'] == 'ready'
        start = time.monotonic()
        print(f'Initialization {start - launched:.2f}s')

        def stream():
            while chunk := source.read(640):
                t = source.tell() / (2 * RATE)
                time.sleep(max(0, start + t - time.monotonic()))
                process.stdin.write(chunk)
                process.stdin.flush()
            process.stdin.close()

        worker = threading.Thread(target=stream)
        worker.start()
        events = []
        for raw in process.stdout:
            t = time.monotonic() - start
            event = json.loads(raw)
            events.append((event['event'], t, event.get('text', '')))
            print(f'{t:.3f}s', event, flush=True)
        worker.join()
        assert process.wait() == 0
    finals = [(t, text) for e, t, text in events if e == 'final']
    onsets = [t for e, t, _ in events if e == 'onset']
    assert len(commands) == len(finals) == len(onsets)
    for command, onset, began, end, (t, text) in zip(commands, onsets, starts, ends, finals):
        print(command, '=>', text, f'onset {(onset-began)*1000:.0f}ms, final {(t-end)*1000:.0f}ms after WAV end')
    print('Exact matches', sum(c == text for c, (_, text) in zip(commands, finals)), '/', len(commands))
