# Disconnected sender trace for #193

This opt-in Linux AMD64 build instruments a copy of the decoded comparison. The ordinary comparison, production inputs and SDK remain unchanged. The trace binary refuses live joins and encoded input. Use the same network-disabled toolchain and paths as [the comparison](../README.md), starting with an empty build directory. Run once after its build, in the same container.

```bash
set -euo pipefail
src=/rtc/experiment-193/trace
bash "$src/build.sh"
cd /build/trace
export LD_LIBRARY_PATH=/input/sdk/agora_sdk ARM=E
cp /build/publisher/av.mp4 .
./trace193 -test.run '^TestComparison193$' -test.v > normal.log
node "$src/check.mjs" normal.log
STALL_PCM=yes ./trace193 -test.run '^TestComparison193$' -test.v > hold.log
node "$src/check.mjs" hold.log --stall
```

For the existing 50 s check, place the approved continuous 720p24 input at
`av.mp4` read-only. Run with `TRACE_SECONDS=50` and pass `--50s` to the checker.
The runtime needs the three executables `trace193`, `witness`, and `reader` in
its working directory, the pinned SDK shared libraries and FFmpeg. Use a
fresh process for each run. Keep all local logs and source media private.

Only lines starting with `TRACE193 ` contain trace JSON. High-rate records
are buffered until playback stops. All timestamps use CLOCK_BOOTTIME
microseconds. Subtract the run's origin to compare with source PTS. The origin is the
midpoint of two clock reads bracketing the playback clock sample. The
reported epochSpan bounds the uncertainty of this conversion. Sort by
timestamp across streams, since output is grouped by kind.

- Audio and video record decoded output offered, enqueue time and depth,
  FIFO receipt, timer entry and exit, dispatch, SDK call boundaries, native
  call boundaries, return code and finish. The video interval before SDK
  entry includes the experimental wait for PCM progress. Audio queue depth
  is in 10 ms blocks, with -1 for an unsampled row. Sent, missed and dropped
  are deltas from handoff and only valid on sampled rows.
- Native timing uses linker wrappers and thread-local storage. Calling-thread
  CPU excludes other threads. The Linux runnable-wait and context-switch
  counters bracket the wider Go call. These observations overlap.
- Thread samples record the OS task ID, name, state, kernel wait channel,
  cumulative CPU and runnable wait. The sampler checks active calls on a
  10 ms ticker, scans all tasks every 250 ms and up to every 40 ms during
  calls. Join by thread ID and require the entire sample interval to fall
  inside a call. A futex wait cannot identify its owner. An unsampled call
  has unknown wait state. Missing counters are -1 and unknown text is '?'.
- System samples include sampler gaps, container CPU usage and throttling,
  CPU and I/O pressure totals and guest steal ticks. The separate witness
  records a 10 ms sleep deadline, actual wake and CPU on every iteration.
  Compare overdue intervals with actual calls without adding overlapping
  durations. Thread pinning, polling and timing have a measurement cost.
- A missing run footer, failed process, missing witness, or omitted thread
  records invalidates the trace. A host may suppress wait channels or
  scheduler counters. Inspect coverage before interpreting a run.

The disconnected run can identify local waiting. It cannot measure receiver
lip sync or establish why the hypervisor or an SDK worker stalled.
