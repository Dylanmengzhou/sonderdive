"""Local Mandarin and English ASR. stdin: mono s16le 16 kHz. stdout: JSONL."""
import json
import sys
from collections import deque
from pathlib import Path

import numpy as np
import sherpa_onnx

RATE = 16_000
WINDOW = 512  # Silero at 16 kHz. 32 ms of mono samples.
MODEL = Path(__file__).resolve().parent / 'model'


def emit(event, **fields):
    print(json.dumps(dict(event=event, **fields), ensure_ascii=False), flush=True)


class PrefixPreview:
    """One disposable stream for the first short pause, sharing model weights.

    No endpoint decision, zero padding or state from this stream is ever
    applied to the primary recognizer. The alternate text is tentative.
    """
    def __init__(self):
        self.stream = None
        self.peak = 0.
        self.quiet = 0

    def advance(self, asr, audio, prefix):
        if self.stream is None:
            self.stream = asr.create_stream()
        self.stream.accept_waveform(RATE, audio)
        while asr.is_ready(self.stream):
            asr.decode_stream(self.stream)
        frame = audio[-WINDOW:]
        power = float(np.dot(frame, frame)) / len(frame)
        self.peak = max(self.peak, power)
        # An energy dip only schedules a speculative decode. Neither this
        # threshold nor the preview output may split an utterance.
        self.quiet = self.quiet + 1 if power < self.peak * 0.004 else 0
        if self.quiet < 2 or not prefix:
            return None
        self.stream.accept_waveform(RATE, np.zeros(RATE, np.float32))
        self.stream.input_finished()
        while asr.is_ready(self.stream):
            asr.decode_stream(self.stream)
        return asr.get_result(self.stream).strip()


def listen(source, publish=emit, *, preview=True, clock=False, step_samples=4096, defer_mode=False):
    asr = sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=str(MODEL / 'tokens.txt'),
        encoder=str(MODEL / 'encoder.int8.onnx'),
        decoder=str(MODEL / 'decoder.onnx'),
        joiner=str(MODEL / 'joiner.int8.onnx'),
        num_threads=2,
    )
    config = sherpa_onnx.VadModelConfig()
    config.silero_vad.model = str(MODEL / 'silero_vad.onnx')
    config.silero_vad.min_speech_duration = 0.096
    config.silero_vad.min_silence_duration = 0.360
    config.silero_vad.max_speech_duration = 30
    vad = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=35)

    # Terra may preload weights while the user is still choosing an ASR mode.
    # This one control byte is consumed before PCM sample zero, never as audio.
    if defer_mode:
        publish('warm')
        mode = source.read(1)
        if mode not in (b'L', b'C'):
            return
        preview = mode == b'L'
        step_samples = 4096 if preview else 1024

    # Keep up to 384 ms including the trigger frame. Coordinates always refer
    # to real PCM samples, never the VAD padding or the ASR flush silence.
    pre = deque(maxlen=12)
    stream = None
    last = ''
    samples = 0
    publish('ready')
    while True:
        block = source.read(WINDOW * 2)
        if block:
            pcm = np.frombuffer(block, dtype='<i2', count=len(block) // 2)
            audio = pcm.astype(np.float32) / 32768.0
            samples += len(audio)
            if len(audio) < WINDOW:
                audio = np.pad(audio, (0, WINDOW - len(audio)))
            vad.accept_waveform(audio)
            if stream is None:
                pre.append((samples - len(pcm), audio))
                if not vad.is_speech_detected() and vad.empty():
                    continue
                onset = samples
                start = pre[0][0]
                tick = start
                publish('onset', audioMs=0, flushing=False,
                        startSample=start, endSample=onset)
                side = PrefixPreview() if preview else None
                stream = asr.create_stream()
                audio = np.concatenate([frame for _, frame in pre])
                pre.clear()
            stream.accept_waveform(RATE, audio)
        if stream is None:
            return
        ended = not block or not vad.empty()
        voice_end = {}
        if ended and not vad.empty():
            # Silero closes a segment only after its trailing silence. Its
            # sample range estimates the speech boundary before that delay.
            segment = vad.front
            tail = segment.start + len(segment.samples)
            if start < tail <= samples:
                voice_end['voiceEndSample'] = tail
        if clock and ended:
            # Let streaming ASR flush immediately in parallel with the local
            # recognizer's look-ahead. PCM and the eventual final agree exactly.
            publish('position', startSample=start, endSample=samples,
                    flushing=True, audioMs=round((samples - onset) * 1000 / RATE), **voice_end)
        elif clock and samples - tick >= step_samples:
            # Publish only consumed PCM. Bytes buffered in the stdin pipe
            # might already belong to the next command.
            tick = samples
            publish('position', startSample=start, endSample=samples)
        if ended:
            # Drive the encoder through its right context immediately. Waiting
            # for live silence here adds ~1 s of end-of-speech latency.
            stream.accept_waveform(RATE, np.zeros(RATE, np.float32))
            stream.input_finished()
        while asr.is_ready(stream):
            asr.decode_stream(stream)
        text = asr.get_result(stream).strip()
        elapsed = round((samples - onset) * 1000 / RATE)
        timing = dict(audioMs=elapsed, flushing=ended)
        if text and text != last:
            publish('partial', text=text, speculative=False, **timing)
        if ended or elapsed > 2560:
            side = None
        if side is not None:
            try:
                guess = side.advance(asr, audio, text)
            except (RuntimeError, ValueError, MemoryError):
                # A failed optional decode cannot invalidate a real utterance.
                print('Prefix preview unavailable', file=sys.stderr, flush=True)
                side = None
                guess = None
            if guess is not None:
                side = None
                if text and guess.startswith(text) and len(guess) > len(text):
                    publish('partial', text=guess, speculative=True, **timing)
        last = text
        if ended:
            timing.update(startSample=start, endSample=samples, **voice_end)
            if text:
                publish('final', text=text, **timing)
            else:
                publish('empty', **timing)
            if not block:
                return
            vad.pop()
            stream = None
            last = ''


if __name__ == '__main__':
    if '--model-dir' in sys.argv:
        MODEL = Path(sys.argv[sys.argv.index('--model-dir') + 1])
    if '--check-runtime' in sys.argv:
        emit('runtime_ready')
        sys.exit(0)
    listen(sys.stdin.buffer, preview='--no-preview' not in sys.argv, clock='--clock' in sys.argv,
           step_samples=1024 if '--fast-clock' in sys.argv else 4096,
           defer_mode='--defer-mode' in sys.argv)
