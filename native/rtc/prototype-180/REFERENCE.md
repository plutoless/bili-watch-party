# Agora sample versus dialogue-first recovery

**Question.** Does the tagged upstream FIFO behavior already handle late picture sends and late audio supply well enough? Which part of the proposed Room logic changes the measurements?

## Source fidelity

The [v2.4.20 example](https://github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/blob/7d2a351ec2b789a63e0e0e31c9df8ec7b0142a81/go_sdk/examples/send_recv_yuv_pcm/send_recv_yuv_pcm.go#L245-L276) forwards remote frames. The experiment fetches that file by immutable commit and checks its SHA-256. The disposable build compiles the example's I420 conversion and its two dequeue-and-submit loops. It replaces their unbounded stop condition with finite counts and joins both workers. The upstream code stays in build scratch space. A wrapper records each call, injects the selected delay, checks return values and applies only the changes listed below. The example's [actual Queue type](https://github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/blob/7d2a351ec2b789a63e0e0e31c9df8ec7b0142a81/go_sdk/rtc/agora_utils.go#L550-L615) is used with 10 ms audio and 20 ms video empty-wait timeouts.

A synthetic source replaces remote callbacks. Each process creates a new unconnected publication. It supplies two seconds of moving I420 at 30 fps and 200 marked 10 ms PCM blocks. All groups enqueue video at real-time deadlines. The experiment does not inject an entire decoded file into a live queue. There is no receiver, token, channel connection or production media. No variant uses the application's full Room worker. The separate [MP4 demo](https://github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/blob/7d2a351ec2b789a63e0e0e31c9df8ec7b0142a81/go_sdk/examples/send_mp4/send_mp4.go#L157-L242) sends encoded H.264 packets on a common loop. Its codec dependencies and scheduling differ from this raw-video path. It is excluded from the matched comparison.

## Matched trials

All REF trials use the Room's 1280 × 720 H.264 configuration and Default/MusicStandard with 48 kHz mono audio. Keep the same source and fresh process boundaries across four cumulative changes.

| Mode | Audio supply | SDK timestamps | Recovery |
|---|---|---|---|
| sample | One block every 10 ms | Both zero, as in the sample | All queued frames in order |
| primed | Top up to 36 outstanding blocks every 50 ms | Both zero | Same FIFO |
| timed | Same top-up | Positive source-based timestamps | Same FIFO |
| follow | Same top-up | Same source timestamps | Before entering the SDK, omit expired pictures based on local PCM consumption |

Every primed group counts admitted input still in the application queue against the same ceiling. This isolates reserve and scheduling behavior. The full Room's decoder coverage, Seek and Pause logic are outside the probe. Follow only drops whole expired intervals after the event position and preserves the last frame. It does not impose a rolling skip budget. In this comparison the converter still processes the old frames, so CPU savings from skipping earlier are unmeasured.

Three repetitions rotate mode order in five conditions. The no-delay control uses the same measurement window. Video delays hold the worker after the successful submission of frame index 15 for 300 or 500 ms. The repeated trial holds it for 150 ms at indices 15, 30 and 45. The audio condition suspends the audio producer from 500 to 750 ms while video continues, then releases due input. The artificial wait does not hold an SDK lock. All other work runs concurrently.

## Reading results

- Queue is local PCM depth near frame 15. Misses count unfilled 10 ms mixer slots from 400 ms of wall time through consumption of the last sample. This excludes startup and deliberate post-end silence. An occasional single-slot delta can occur at a sampling boundary. A drop and a missed slot are distinct.
- Backlog is peak queued pictures at delayed returns. Submitted plus intentionally skipped equals 60. Encoded is the native local encoded-frame delta 200 ms after completion. Expired submissions count whole intervals already past the PCM cursor at admission. A high encoded count alone does not establish useful motion.
- The 100 ms count includes calls starting in the first 100 ms after the worker resumes. For repeated holds it sums all three windows. Short intervals are successive call starts less than half a 30 fps interval apart. Longest interval measures call starts throughout the trial. Neither interval is a rendered freeze.
- First audio lead compares consumed sound and picture source time after the first post-event submission. Alignment is measured from frame 15 to the first of three consecutive post-event calls within 34 ms of the PCM position. A value of -1 means no such run before the end. The repeated condition measures first-event alignment only. Both are sender proxies and do not measure perceived lip sync. This reporting convention creates no receiver acceptance target.
- The demo's live callbacks, neural audio processing and network delivery are outside the comparison. No conclusions about lock independence, underlying incident cause or actual receiver playback follow from this experiment.

## Reproduce

Run from this prototype directory with the verified SDK directory and toolchain as the other probes. Fetching source is the only network step in compare.sh. Compilation and publication use a network-disabled Linux AMD64 container. Use the local pinned toolchain image. The summary script validates the full condition matrix and emits a CSV.

```sh
./compare.sh /path/to/scratch/sdk "$TOOLCHAIN_IMAGE" > /tmp/room-reference.log
python3 summarize-reference.py < /tmp/room-reference.log > /tmp/room-reference.csv
```

Pass `profile` as the optional third argument to compare.sh to append six video-only checks. The separate PROFILE configuration requests the sample's AV1 640 × 480, AI Server, default profile and 16 kHz input. The same real-time source pattern and upstream loops run independently. These rows are not pooled with matched trials. Unavailable audio-dependent fields are blank.

## Recorded comparison

The matched run used the pinned Linux AMD64 SDK on Apple Silicon in Docker Desktop. All 156 SDK inputs passed verification. Each row below is the median of three rotated trials. Each trial accounted for all 200 audio blocks. The SDK emitted an ains.so startup warning. No neural audio processing was evaluated.

1. Normal motion encoded 58 of 60 submissions across all four modes. The sample's three no-delay audio misses were 0, 10 and 10 ms. Treat small deltas cautiously. When PCM production was delayed by 250 ms the sample missed 240, 250 and 240 ms. Adding the reserve alone gave zero in all three runs.
2. After a 500 ms video delay the sample sent 16 frames in the next 100 ms, including stale pictures. Reserve and timestamps alone left that count unchanged. Following consumed sound reduced it to four. The first resumed picture's source position trailed local audio by 467 versus 10 ms. The median longest interval between video submissions was still 514 ms in the follow group, versus 506 ms for the sample.
3. Intentional recovery has a cost. The sample submitted 60 pictures and encoded 49. Following sound intentionally skipped 14, submitted 46 and encoded 44. There is no evidence here of which exact pictures a viewer received. In the three-hold trial the follow group still had three intervals shorter than half a frame. Check the transition from the covering frame to the next deadline in the integrated worker.
4. The initial attempt to use the same PCM accounting on AI Server timed out with zero pushed and sent counter deltas despite successful calls. The [wrapper creates a direct track in this mode](https://github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/blob/7d2a351ec2b789a63e0e0e31c9df8ec7b0142a81/go_sdk/rtc/local_audio_track.go#L25-L43). All six separate video-only runs again returned zero on these two audio counters. Normal encoded frame counts were 56, 57 and 56. With 500 ms delay, the queue contained 15 pictures at return, and the sample submitted 18 pictures within 100 ms in all three runs. Encoded totals were 50, 52 and 52. No audio measurement or perceived result can be inferred from these zeros.

| Profile | Event | Method | queue_ms | missed_ms | backlog | submitted | skipped | encoded | expired_submissions | first_100ms_pushes | short_intervals | longest_interval_ms | first_audio_lead_ms | alignment_ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| REF | normal | sample | 20 | 10 | 0 | 60 | 0 | 58 | 0 | 0 | 0 | 39 | -3 | 38 |
| REF | normal | primed | 360 | 0 | 0 | 60 | 0 | 58 | 0 | 0 | 0 | 40 | -3 | 38 |
| REF | normal | timed | 350 | 0 | 0 | 60 | 0 | 58 | 0 | 0 | 0 | 38 | -3 | 39 |
| REF | normal | follow | 360 | 0 | 0 | 60 | 0 | 58 | 0 | 0 | 0 | 39 | -3 | 38 |
| REF | video300 | sample | 20 | 0 | 9 | 60 | 0 | 53 | 9 | 12 | 10 | 306 | 277 | 371 |
| REF | video300 | primed | 360 | 0 | 9 | 60 | 0 | 53 | 9 | 12 | 10 | 306 | 267 | 374 |
| REF | video300 | timed | 360 | 0 | 9 | 60 | 0 | 53 | 10 | 12 | 10 | 306 | 277 | 377 |
| REF | video300 | follow | 360 | 0 | 9 | 52 | 8 | 50 | 0 | 4 | 0 | 311 | 0 | 318 |
| REF | video500 | sample | 10 | 0 | 15 | 60 | 0 | 49 | 17 | 16 | 18 | 506 | 467 | 620 |
| REF | video500 | primed | 350 | 0 | 15 | 60 | 0 | 49 | 17 | 16 | 17 | 507 | 477 | 616 |
| REF | video500 | timed | 360 | 0 | 15 | 60 | 0 | 49 | 17 | 16 | 17 | 506 | 467 | 614 |
| REF | video500 | follow | 360 | 0 | 15 | 46 | 14 | 44 | 0 | 4 | 0 | 514 | 10 | 521 |
| REF | repeated | sample | 20 | 10 | 4 | 60 | 0 | 57 | 11 | 21 | 14 | 157 | 117 | 189 |
| REF | repeated | primed | 360 | 0 | 4 | 60 | 0 | 57 | 12 | 21 | 13 | 156 | 127 | 189 |
| REF | repeated | timed | 360 | 0 | 4 | 60 | 0 | 57 | 13 | 21 | 13 | 157 | 117 | 189 |
| REF | repeated | follow | 350 | 0 | 4 | 51 | 9 | 49 | 0 | 12 | 3 | 162 | 17 | 164 |
| REF | audio250 | sample | 10 | 240 | 0 | 60 | 0 | 58 | 0 | 0 | 0 | 39 | -33 | -1 |
| REF | audio250 | primed | 310 | 0 | 0 | 60 | 0 | 58 | 0 | 0 | 0 | 38 | -3 | 39 |
| REF | audio250 | timed | 310 | 0 | 0 | 60 | 0 | 58 | 0 | 0 | 0 | 40 | -13 | 38 |
| REF | audio250 | follow | 310 | 0 | 0 | 60 | 0 | 58 | 0 | 0 | 0 | 37 | -3 | 38 |
