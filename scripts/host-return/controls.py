"""Offline analysis of the approved 106 s controls capture, with its original clip."""
import json
from pathlib import Path
import subprocess
import sys

import numpy as np


def features(audio):
    frames = audio[:audio.size // 480 * 480].reshape(-1, 480)
    spectrum = abs(np.fft.rfft(frames * np.hanning(480), axis=1))[:, 1:81]
    return np.log1p(60 * np.sqrt(np.mean(spectrum.reshape(-1, 16, 5) ** 2, axis=2)))


def normalize(values):
    centered = values - values.mean(axis=-2, keepdims=True)
    return centered / np.maximum(1e-10, np.linalg.norm(centered, axis=(-2, -1), keepdims=True))


def inspect(prefix, trace, clicks, sound, picture):
    details = json.loads(Path(prefix + '-details.json').read_text())
    first, context, block, rate = details['soundStart']
    raw = np.fromfile(prefix + '-pcm.f32', '<f4')
    if rate != 48000 or abs(raw.size - (details['soundEnd'][1] - context) * rate - block) > 1 or trace['errs']:
        raise ValueError('Unreliable capture')
    origin = trace['wall'] - trace['go']
    offset = first - block / 48 + origin
    frames = np.array([row[3] for row in trace['v']], float)
    times = np.array([row[1] for row in trace['v']]) + origin
    pause, resume, end = (clicks[key]['wall'] for key in ('pause-click', 'play-click', 'source-ended'))
    rms = (raw[:raw.size // 480 * 480].reshape(-1, 480) ** 2).mean(axis=1)
    audible = offset + np.flatnonzero(rms > 10 ** -4.5) * 10
    gap = np.argmax(np.where((times[:-1] >= pause - 1000) & (times[:-1] < resume), np.diff(times), -1))
    print(prefix, 'stop / restart / last relative to clicks and source EOF (ms)')
    print('audio', round(audible[audible < pause + 2700].max() + 10 - pause),
          round(audible[audible > resume - 400].min() - resume), round(audible.max() + 10 - end))
    print('picture', times[gap] - pause, times[gap + 1] - resume, times[-1] - end)
    measured = features(raw)
    # Fixed windows relative to Ready for this recording. Recheck them if the timing or input changes.
    for at, span in [(81900, 1500), (90500, 430), (93200, 700), (96000, 1800),
                     (98100, 1900), (101000, 1900), (111650, 230)]:
        start = trace['wall'] + at
        index = round((start - offset) / 10)
        size = span // 10
        keys = np.arange(at // 10 - 800, min(len(sound) - size + 1, at // 10))
        candidates = sound[keys[:, None] + np.arange(size)]
        scores = (normalize(candidates) * normalize(measured[index:index + size])).sum(axis=(1, 2))
        audio_delay = offset + index * 10 - trace['wall'] - keys[scores.argmax()] * 10
        keep = (times >= start) & (times < start + span)
        grid = np.arange(0, 8001, 20)
        indices = np.rint((times[keep] - trace['wall'] - grid[:, None]) * 24 / 1000).astype(int)
        error = np.sqrt(((picture[np.clip(indices, 0, len(picture) - 1)] - frames[keep]) ** 2).mean(axis=(1, 2)))
        video_delay = grid[error.argmin()]
        margin = error[abs(grid - video_delay) > 500].min() - error.min()
        lead = round(audio_delay - video_delay) if margin >= 2 and scores.max() >= .8 else None
        print(at, 'matched audio ms', round(at - audio_delay), 'score', round(float(scores.max()), 2),
              'picture lead ms', lead)


if __name__ == '__main__':
    directory, clip = sys.argv[1:]

    def decode(*args):
        return subprocess.check_output(['ffmpeg', '-nostdin', '-v', 'error', '-i', clip, *args, '-'])

    audio = features(np.frombuffer(decode('-map', '0:a:0', '-ar', '48000', '-ac', '1', '-f', 'f32le'), '<f4'))
    video = decode('-map', '0:v:0', '-vf', 'fps=24,scale=8:5:flags=area,format=gray', '-f', 'rawvideo')
    images = np.frombuffer(video, np.uint8).reshape(-1, 40).astype(float)
    seats = [str(Path(directory) / f'seat-{i}') for i in range(2)]
    traces = [json.loads(Path(p + '.json').read_text()) for p in seats]
    events = {item['event']: item for trace in traces for item in trace['controls']}
    for name, data in zip(seats, traces):
        inspect(name, data, events, audio, images)
