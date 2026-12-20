# Does splitting audio and video protect dialogue when a picture send is late?

Disposable offline comparison for [#180](https://github.com/plutoless/bili-watch-party/issues/180). Keep it off the release path. It does not modify the Room worker. Use the existing pinned Linux AMD64 toolchain and SDK inputs, as in the [earlier PCM probe](https://github.com/plutoless/bili-watch-party/tree/2ec53a80aaabe903e6f2f36670c52f7cea577be6/native/rtc/prototype-178).

From this directory, run the following with an empty scratch directory for the SDK. The runner checks all 156 SDK hashes, builds in a scratch copy, and runs disconnected inside a network-disabled container. There is no Connect call, room, credential, receiver or private media.

```sh
python3 ../recipe/acquire-agora.py /path/to/scratch/sdk
./run.sh /path/to/scratch/sdk "$TOOLCHAIN_IMAGE" 3 > /tmp/probe-180.txt
python3 summarize.py < /tmp/probe-180.txt
```

## What changes between arms

All arms publish the same two seconds of synthetic 1280 × 720 I420 motion at 30 fps and 200 tagged 10 ms blocks of 48 kHz mono PCM16. The synthetic source is fully available. No decoder or file I/O runs during a trial. One unconnected SDK connection uses Default/MusicStandard, raw YUV and H.264. The trial makes a single video submission at 500 ms and delays returning its successful result to the scheduler by 0, 300 or 500 ms. The real SDK continues operating. The delay is injected **after** the native call. This isolates a late sender task and cannot reproduce a lock held inside the SDK, machine suspension or network trouble.

- **serial** and **serial-follow** gate all media writes together. **dual** and **dual-follow** allow independent audio writes on the same connection. The sampler can read statistics in every arm. Only the audio worker submits PCM. It refills about every 50 ms, counting submitted but unconsumed blocks against the reserve. No media writes race teardown.
- **serial** and **dual** keep every picture. After a delayed return, they shift remaining picture deadlines, drain the admitted audio once and withhold further audio until its shifted deadline. These are simplified recovery policies. Neither is a replay of the production worker.
- **serial-follow** and **dual-follow** use the consumed PCM count at return to choose the covering video frame, skipping only obsolete unsubmitted pictures. They pace later frames from that position. No jump in either audio sequence. This experiment deliberately does not impose a skip limit.
- The four modes rotate across conditions and repetitions. A zero-delay arm checks background gaps. Compare like-for-like within the same reserve and delay. Accounting checks require 200 blocks pushed and consumed, no additional audio drops, and 60 pictures accounted for by submissions plus intentional skips.

## Reading the measurements

All durations are milliseconds unless marked otherwise. The native audio counters count 10 ms slots. Each row reports the queued amount immediately before the affected picture, new pushes and consumption during its delay, missed slots during the delay, then missed slots through consumption of the final block. Misses are missing playout opportunities at the local mixer. They do not imply lost source samples. Sampling stops at drain to exclude the inter-trial silence. An independent 2 ms stats poll near drain can still straddle a counter update. Duration totals cannot establish the longest audible interruption.

The local encoder count is a delta sampled 160 ms after both tracks finish. It does not identify which images were displayed. Peak spacing measures video call starts. The picture content position is compared with cumulative local PCM consumption, with a late sample at source time 1.5 s. The alignment proxy is the first of three consecutive post-event submissions within 34 ms of that audio counter, measured from the event start, or -1 if absent. It is a reporting convention for this 30 fps probe. It is not a receiver target. The sampled peak lead includes the end of the injected delay. Call maxima and overlap use actual wrapper intervals excluding the injected sleep. Overlap cannot prove progress in both native paths at the same instant.

The probe does not test Pause, Seek, simultaneous cancellation, real conversation, repeated events, network delivery, decoding or perceptual lip sync. A supported Room integration would need safe lifetime coordination and a separate control/recovery check.

## Captured offline run

Three rotated repetitions per condition, 48 trials in total. The checked-in table is a summary of synthetic measurements. Each cell below is the median of its own column. The build used Go 1.27.4, the pinned Linux AMD64 SDK under Docker Desktop on Apple Silicon, and the current repository recipe. A startup warning said that ains.so did not load. The probe used the default audio scenario and music profile. All trials advanced both native counters and completed the accounting checks. These timings are environment-specific.

All 24 dual trials had overlapping audio and video wrapper intervals. No gated trial did. The median per-trial maximum PCM call took 10.16 ms for dual and 0.33 ms for serial, so independence of native execution cannot be assumed. One zero-delay serial-follow control had a 10 ms miss. The remaining eleven zero-delay controls had none. No trial in the delayed dual-follow group registered an audio miss. With a 360 ms reserve and a 500 ms delay, that group intentionally omitted 14 of 60 pictures. The 506 ms median gap between picture submissions remained visible in the sender trace.

| cap | delay | mode | n | prior_ms | added_ms | miss_during_ms | miss_after_ms | all_miss_ms | skip | encoded | peak_spacing_ms | realign_ms | peak_lead_ms | offset_late_ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 180 | 0 | dual | 3 | 160 | 0 | 0 | 0 | 0 | 0 | 60 | 34 | 38 | 10 | 0 |
| 180 | 0 | dual-follow | 3 | 160 | 0 | 0 | 0 | 0 | 0 | 60 | 34 | 38 | 10 | 10 |
| 180 | 0 | serial | 3 | 150 | 0 | 0 | 0 | 0 | 0 | 60 | 34 | 38 | 4 | 0 |
| 180 | 0 | serial-follow | 3 | 150 | 0 | 0 | 0 | 0 | 0 | 60 | 34 | 38 | 4 | -10 |
| 180 | 300 | dual | 3 | 150 | 310 | 0 | 300 | 300 | 0 | 60 | 340 | 745 | 307 | -10 |
| 180 | 300 | dual-follow | 3 | 160 | 300 | 0 | 0 | 0 | 8 | 52 | 305 | 313 | 310 | 0 |
| 180 | 300 | serial | 3 | 150 | 0 | 160 | 140 | 300 | 0 | 60 | 339 | 444 | 140 | 0 |
| 180 | 300 | serial-follow | 3 | 160 | 0 | 150 | 10 | 160 | 3 | 57 | 306 | 314 | 150 | -10 |
| 360 | 300 | dual | 3 | 340 | 300 | 0 | 310 | 310 | 0 | 60 | 339 | 944 | 307 | -10 |
| 360 | 300 | dual-follow | 3 | 340 | 300 | 0 | 0 | 0 | 8 | 52 | 306 | 313 | 300 | 0 |
| 360 | 300 | serial | 3 | 340 | 0 | 0 | 300 | 300 | 0 | 60 | 340 | 611 | 300 | 0 |
| 360 | 300 | serial-follow | 3 | 330 | 0 | 0 | 0 | 0 | 8 | 52 | 306 | 313 | 310 | 0 |
| 360 | 500 | dual | 3 | 340 | 510 | 0 | 510 | 510 | 0 | 60 | 539 | 1345 | 514 | 0 |
| 360 | 500 | dual-follow | 3 | 340 | 520 | 0 | 0 | 0 | 14 | 46 | 506 | 514 | 510 | 0 |
| 360 | 500 | serial | 3 | 330 | 0 | 180 | 330 | 510 | 0 | 60 | 539 | 811 | 330 | 0 |
| 360 | 500 | serial-follow | 3 | 330 | 0 | 170 | 10 | 180 | 8 | 52 | 506 | 514 | 330 | -10 |

## Pause and backward Seek while the video result is outstanding

Run `./run.sh /path/to/scratch/sdk "$TOOLCHAIN_IMAGE" controls` from this directory. This comparison uses the same local publication and the Room's native clear operation. It never joins a channel. Every trial prefills 36 PCM blocks starting at 0.5 seconds of source time. A second accepted video result is held by the sender for 300 or 500 ms. The synthetic control closes admission 60 ms into that hold. The Seek case starts at the commit of an already prepared replacement. Preparation and refusal are outside this check.

The **wait** order joins the video task before clearing sound. The **early** order lets the audio owner clear immediately while waiting for the entered picture in parallel. Both close admission under the same lock as entry, wait for the prior work and reconcile the mixer before opening another generation. Pause then continues at the block inferred from the mixer count. Seek starts at source zero. Two explicit stale attempts per trial must be rejected after reopening. Replacement timestamps remain increasing, and the local mixer must advance by twelve new blocks. The delay before Continue and final observation sleeps are test fixtures only.

Three rotated repetitions per operation, delay and order produced 24 trials. The local SDK reported the following changes between the control snapshot and settlement. Times count mixer slots in 10 ms units.

| Order | Trials | Extra mixer advancement, median (range) | Time to clear, median | Time to settle both, median |
|---|---:|---:|---:|---:|
| Wait for video first | 12 | 240 ms (230–250) | 341.62 ms | 341.5 ms |
| Clear audio independently | 12 | 10 ms (10–20) | 0.73 ms | 340.5 ms |

Measured clear time has finer resolution than reported settlement time, which truncates to integer milliseconds. All 48 explicit stale attempts were rejected and all 24 replacements accounted for twelve blocks. Early clear left at most one queued block immediately after the call. No fixed one-block adjustment is safe. The 10 ms median is a sender counter delta. It does not measure perceived stop time or demonstrate sample identity. No test forces a vendor-internal lock, proves flush of a remote decoder, or establishes a safe concurrent SDK release. The native library reported the same ains.so startup warning as in the playback probe.

[Compare against the actual tagged Agora queue workers](REFERENCE.md) for the independent reference experiment, including recovery bursts, late audio supply, repeated holds and an AV1 profile cross-check.
