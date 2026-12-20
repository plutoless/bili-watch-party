"""Aggregate the disconnected #180 probe. Usage: python3 summarize.py < output.txt"""
import collections
import statistics
import sys

data = collections.defaultdict(list)
for line in sys.stdin:
    if not line.startswith("DATA "):
        continue
    _, *values = line.split()
    if values[0] == "rep":
        header = values
        continue
    assert len(header) == len(values)
    row = dict(zip(header, values))
    name = row.pop("mode")
    r = {key: int(value) for key, value in row.items()}
    assert r["audio_sent"] == 200
    assert r["sent_video"] + r["skip"] == 60
    assert r["miss_during_ms"] + r["miss_after_ms"] == r["all_miss_ms"]
    assert r["encoded"] > 0
    data[r["cap_ms"], r["delay_ms"], name].append(r)

fields = "prior_ms added_ms miss_during_ms miss_after_ms all_miss_ms skip encoded peak_spacing_ms realign_ms peak_lead_ms offset_late_ms".split()
print("| cap | delay | mode | n | " + " | ".join(fields) + " |")
print("|" + "---|" * (4 + len(fields)))
for key, rows in sorted(data.items()):
    metrics = [statistics.median(r[f] for r in rows) for f in fields]
    print("| " + " | ".join(map(str, [*key, len(rows), *metrics])) + " |")
