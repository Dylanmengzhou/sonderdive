"""Real, offline TTS -> Silero -> X-ASR segment-boundary test. No microphone."""
import io
import unittest

from asr import RATE, WINDOW, listen
from benchmark import synthesize


class SegmentTest(unittest.TestCase):
    def test_streaming_watermarks_and_vad_tail(self):
        clip = synthesize('把这个文件夹放在左边一点')
        source = io.BytesIO(clip + bytes(RATE * 2))
        events = []

        def collect(event, **data):
            if event in ('onset', 'position', 'final', 'empty'):
                self.assertEqual(data['endSample'], source.tell() // 2)
                events.append((event, data))

        listen(source, collect, preview=False, clock=True, step_samples=1024)
        positions = [e for event, e in events if event == 'position']
        self.assertGreater(len(positions), 3)
        self.assertEqual(positions[2]['endSample'] - positions[1]['endSample'], 1024)
        self.assertEqual(sum(bool(e.get('flushing')) for e in positions), 1)
        self.assertEqual(events[-1][0], 'final')
        end = events[-1][1]
        for key in ('startSample', 'endSample', 'voiceEndSample'):
            self.assertEqual(positions[-1][key], end[key])
        self.assertLess(end['startSample'], end['voiceEndSample'])
        self.assertLess(end['voiceEndSample'], end['endSample'])
        self.assertLess(abs(end['voiceEndSample'] - len(clip) // 2), RATE // 3)

    def test_one_shot_mode_selection_keeps_pcm_clock_at_zero(self):
        clip = synthesize('请把这个图标移到中间') + bytes(RATE * 2)
        for mode, step in ((b'L', 4096), (b'C', 1024)):
            source = io.BytesIO(mode + clip)
            events = []

            def collect(event, **data):
                if event == 'warm':
                    self.assertEqual(source.tell(), 0)
                if event == 'ready':
                    self.assertEqual(source.tell(), 1)
                if 'endSample' in data:
                    self.assertEqual(data['endSample'] * 2, source.tell() - 1)
                events.append((event, data))

            listen(source, collect, clock=True, defer_mode=True)
            self.assertEqual([event for event, _ in events[:3]], ['warm', 'ready', 'onset'])
            ticks = [data['endSample'] for event, data in events
                     if event == 'position' and not data.get('flushing')]
            self.assertEqual(ticks[1] - ticks[0], step)
            self.assertEqual(events[-1][0], 'final')

    def test_continuous_audio(self):
        phrases = ['打开计算器', '确认执行']
        first, second = (synthesize(text) for text in phrases)
        gap = bytes(RATE * 2)
        pcm = gap + first + gap + second
        # Deliberately end the second utterance at EOF on a partial VAD frame.
        pcm += bytes(2 * ((17 - len(pcm) // 2) % WINDOW))
        source = io.BytesIO(pcm)
        events = []

        def collect(event, **data):
            if event in ('onset', 'final', 'empty'):
                self.assertEqual(data['endSample'], source.tell() // 2)
                events.append((event, data))

        listen(source, collect)
        self.assertEqual([event for event, _ in events], ['onset', 'final'] * 2)
        self.assertEqual([e['text'] for kind, e in events if kind == 'final'], phrases)
        previous_end = 0
        for i, clip in enumerate([first, second]):
            onset = events[i * 2][1]
            final = events[i * 2 + 1][1]
            start, trigger, end = onset['startSample'], onset['endSample'], final['endSample']
            self.assertEqual(final['startSample'], start)
            self.assertLessEqual(previous_end, start)
            self.assertEqual(trigger - start, WINDOW * 12)
            self.assertLess(trigger, end)
            self.assertIn(clip, pcm[start * 2:end * 2])
            self.assertEqual(onset['audioMs'], 0)
            self.assertFalse(onset['flushing'])
            self.assertTrue(final['flushing'])
            self.assertEqual(final['audioMs'], round((end - trigger) * 1000 / RATE))
            previous_end = end
        self.assertEqual(previous_end, len(pcm) // 2)


if __name__ == '__main__':
    unittest.main()
