"""Real, offline TTS -> Silero -> X-ASR segment-boundary test. No microphone."""
import io
import unittest

from asr import RATE, WINDOW, listen
from benchmark import synthesize


class SegmentTest(unittest.TestCase):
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
