# Can a short PCM fragment end before a gap?

Throwaway local SDK experiment for #169, based on d752af8. Keep this branch outside the application release.

Use the existing Linux x86-64 RTC toolchain image built from `native/rtc/recipe/Dockerfile.toolchain`. Supply the image tag in `RTC_TOOLCHAIN`. From the repository root, acquire the pinned public SDK once or reuse an existing verified copy.

```sh
work=$(mktemp -d)
python3 native/rtc/recipe/acquire-agora.py "$work/sdk"
native/rtc/prototype-169/run.sh "$work/sdk" "$RTC_TOOLCHAIN"
```

The runner verifies the SDK files and compiles the probe with networking disabled. It creates a local track with an inert ID. It never joins a channel or publishes. It observes PCM at a local sink and makes no claim about a remote speaker.

## Interpretation

After four complete 10 ms blocks, send A, wait for its duration plus 78 ms, then send a full B and four following blocks. Marker values distinguish A and B in the callback. Both the wait and the integer millisecond presentation timestamps leave an interval. The wait can overshoot. The 240-sample case has an exact 5 ms duration. This is an input boundary experiment, not a measurement of network timing.

A successful result would show all of A before B and no mixed callback. The pinned 4.4.32.179 build 28561 produced these results on both the standard and direct custom tracks.

| A samples | A seen before B | First callback containing B |
| ---: | ---: | --- |
| 480 | 480 | 480 B |
| 176 | 0 | 176 A + 304 B |
| 396 | 0 | 396 A + 84 B |
| 240 | 0 | 240 A + 240 B |

All send calls returned zero. In the last two runs, clearing the standard track buffer after sending A returned zero. No A samples were observed through four following blocks and a further 150 ms wait. Clearing did not deliver A.

## Why 176 and 396?

Use FFmpeg 5.1.9 in the same toolchain in a scratch directory. The first step models a jump after 141 decoded AAC units. For the second case change 3438 to 3402 and 142 to 131. Packet zero carries priming.

```sh
ffmpeg -v error -f lavfi -i sine=f=440:r=44100:d=6.82 -c:a aac regular.m4a
ffmpeg -v error -i regular.m4a -c copy -bsf:a 'setts=ts=PTS+3438*gte(N\,142)+2700*gte(N\,212)+3100*gte(N\,277)' gap.m4a
ffmpeg -copyts -i gap.m4a -vn -af 'aresample=48000:osf=s16:ochl=mono,asettb=1/48000,ashowinfo@recoveryPCM' -f s16le - >/dev/null
```

The first discontinuities in the 48 kHz output were 157136 to 160878 and 144876 to 148579, measured from the preceding exclusive end. The remainders after complete blocks were 157136 − 327 × 480 = 176 and 144876 − 301 × 480 = 396 samples. These are synthetic reproductions of the timing pattern.
