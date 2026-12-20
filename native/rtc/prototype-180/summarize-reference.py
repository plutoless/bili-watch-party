"""Read the logs from compare.sh. Output one CSV containing the numeric rows."""
import csv
import sys
from itertools import product

columns = 'profile repeat mode event queue_ms missed_ms backlog submitted skipped encoded expired_submissions first_100ms_pushes short_intervals longest_interval_ms first_audio_lead_ms alignment_ms consumed_blocks'.split()
rows = []
keys = set()
for line in sys.stdin:
    if line.startswith('VIDEO '):
        _, rep, mode, event, *values = line.split()
        backlog, submitted, encoded, burst, short, spacing, calls, sent, pushed = map(int, values)
        assert calls == 200 and submitted == 60 and 0 < encoded <= submitted
        # Direct PCM mode has no comparable queued-mixer counters.
        row = ['PROFILE', int(rep), mode, event, '', '', backlog, submitted, 0,
               encoded, '', burst, short, spacing, '', '', '']
        key = tuple(row[:4])
        assert key not in keys
        keys.add(key)
        rows.append(row)
        continue
    if not line.startswith('REF '):
        continue
    source, rep, mode, event, *values = line.split()
    assert len(values) + 4 == len(columns)
    row = [source, int(rep), mode, event] + list(map(int, values))
    d = dict(zip(columns, row))
    assert d['submitted'] + d['skipped'] == 60
    assert d['consumed_blocks'] == 200 and 0 < d['encoded'] <= d['submitted']
    assert d['skipped'] == 0 or mode == 'follow'
    key = tuple(row[:4])
    assert key not in keys
    keys.add(key)
    rows.append(row)

expected = set(product(['REF'], [1, 2, 3], ['sample', 'primed', 'timed', 'follow'],
                       ['normal', 'video300', 'video500', 'repeated', 'audio250']))
if any(row[0] == 'PROFILE' for row in rows):
    expected.update(product(['PROFILE'], [1, 2, 3], ['sample'], ['normal', 'video500']))
assert keys == expected, (expected - keys, keys - expected)
writer = csv.writer(sys.stdout)
writer.writerow(columns)
writer.writerows(rows)
