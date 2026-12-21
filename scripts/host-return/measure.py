"""Offline replay of the private arm E comparison. Takes capture directory and retained reference JSON."""
import base64
import json
from pathlib import Path
import sys

import numpy as np
from scipy.ndimage import gaussian_filter1d as smooth


def offsets(audio, start, times, frames, sound, picture):
    # Same feature grids, tie checks and reliability rules as the server comparison.
    signal = audio[:len(audio) // 480 * 480]
    features = []
    for data in (signal, np.diff(signal, prepend=0)):
        energy = (data.reshape(-1, 480) ** 2).mean(axis=1)
        features.append(np.maximum(-580, 100 * np.log10(energy + 1e-10)))
    measured = smooth(np.stack(features, axis=1), 1, axis=0)
    a_grid = np.arange(-6000, 6001, 10)
    v_grid = np.arange(-6000, 6001, 20)
    windows = [(0, 1800), (3000, 6200), (6000, 9400), (9900, 12000), (13000, 16000)]
    for lo, hi in windows + [(t, t + 4000) for t in range(16000, 104000, 4000)]:
        target = np.arange(lo + 5, hi, 10)
        energy = np.stack([np.interp(target, np.arange(len(measured)) * 10 + 5 + start, channel)
                           for channel in measured.T], axis=1)
        reference = sound[np.clip(np.rint((target - a_grid[:, None]) / 10).astype(int), 0, len(sound) - 1)]
        x = energy - energy.mean(axis=0)
        y = reference - reference.mean(axis=1, keepdims=True)
        correlation = ((y * x).mean(axis=1) / np.maximum(.01, y.std(axis=1) * x.std(axis=0))).mean(axis=1)
        best = correlation.argmax()
        a = a_grid[best]
        keep = (times >= lo) & (times < hi) & (frames.mean(axis=1) > 5)
        if not keep.any():
            yield lo, hi, None, None, None
            continue
        indices = np.rint((times[keep] - v_grid[:, None]) * 24 / 1000).astype(int)
        diff = picture[np.clip(indices, 0, len(picture) - 1)] - frames[keep]
        error = np.sqrt((diff ** 2).mean(axis=(1, 2)))
        v = v_grid[error.argmin()]
        reliable = (correlation[best] >= .80 and
                    correlation[best] - correlation[abs(a_grid - a) > 500].max() >= .10 and
                    error[abs(v_grid - v) > 500].min() - error.min() >= 2)
        yield lo, hi, int(a), int(v) if reliable else None, int(a - v) if reliable else None


def seat(prefix, sound, picture):
    trace = json.loads(Path(prefix + '.json').read_text())
    details = json.loads(Path(prefix + '-details.json').read_text())
    first, context, block, rate = details['soundStart']
    audio = np.fromfile(prefix + '-pcm.f32', dtype='<f4').astype(float)
    expected = (details['soundEnd'][1] - context) * rate + block
    if rate != 48000 or abs(audio.size - expected) > 1 or trace['errs']:
        raise ValueError('Unreliable capture')
    start = first - trace['go'] - block / 48
    frames = np.array([row[3] for row in trace['v']], float)
    times = np.array([row[1] for row in trace['v']]) - trace['go']
    if times[0] > 1000 or times[-1] < 104000 or start + audio.size / 48 < 104000:
        raise ValueError('Incomplete comparison')
    gaps = np.diff(times[(times >= 1000) & (times < 104000)])
    print(prefix, 'gaps >=200 ms, longest ms', (gaps >= 200).sum(), max(gaps))
    return list(offsets(audio, start, times, frames, sound, picture)), trace['wall']


if __name__ == '__main__':
    reference = json.loads(Path(sys.argv[2]).read_text())
    picture = np.frombuffer(base64.b64decode(reference['v']), dtype='u1').astype(float).reshape(-1, 40)
    sound = smooth(np.maximum(-580, np.array(reference['a'], float)), 1, axis=0)
    (host, h), (guest, g) = [seat(str(Path(sys.argv[1]) / f'seat-{i}'), sound, picture) for i in range(2)]
    primary = {9900, 13000, 16000, 24000, 28000, 32000, 36000, 48000, 52000, 60000, 84000, 88000, 92000}
    common = []
    print('startMs endMs hostLeadMs guestLeadMs hostSpeechLaterMs')
    for left, right in zip(host, guest):
        comparable = left[4] is not None and right[4] is not None
        print(*left[:2], left[4], right[4], left[2] + h - right[2] - g if comparable else None)
        if comparable and left[0] in primary:
            common.append([left[4], right[4]])
    if len(common) == len(primary):
        print('median / worst absolute ms', np.median(np.abs(common), axis=0), np.max(np.abs(common), axis=0))
    else:
        print('Recompute both baselines on the reduced intersection before comparing.')
