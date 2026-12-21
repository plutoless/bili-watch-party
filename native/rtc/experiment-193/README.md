# Experiment for #193

This disposable branch measures continuous first playback from zero on a 1280 × 720 H.264/AAC file. It cannot implement Room controls, recovery or safe deployment. The comparison uses one fresh gateway connection per run. Arms A and B use the independent file workers from #192, the same PCM reader and the default music profile. The harness samples local PCM track statistics on the first block and every ten blocks. Its instrumentation and synthetic authorization boundary differ from the deployed application.

- A reads decoded I420 pictures and supplies them to the SDK encoder.
- B uses the H.264 bitstream filter and [Agora's encoded-image sender](https://github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/blob/v2.4.20/go_sdk/examples/send_mp4/send_mp4.go#L214-L239). The encoded stream is never decoded on the sender. The reader carries PTS for observation and DTS for pacing in file order. Negative initial decode times are immediately due. Source capture, presentation and decode fields passed to Agora are zero, as in the example. The MP4 example’s single packet loop and sleep calls are not used. A pre-encoded black keyframe replaces the neutral YUV picture during preparation.

- [C builds the tagged Agora MP4 file example](send-mp4/README.md) with its own single packet loop and publication configuration. It adapts decoded PCM at the SDK boundary. A and B remain historical controls.

## Disconnected check for A and B

Mount the pinned v2.4.20 SDK read-only at `/input/sdk` and this branch's native RTC directory read-only at `/rtc` in the repository's Linux AMD64 build toolchain. Use empty writable `/build` and `/out` directories and disable networking. Run `bash /rtc/experiment-193/offline.sh`. It creates a six-second synthetic 24 fps fixture with reordered frames, checks the entire Annex B stream against FFmpeg stream copy and exercises both senders. The temporary build edits only a copy of the production inputs.

Offline success checks the stream and local calls. It cannot establish remote decode, sync, delivery, or behavior after an arbitrary Seek. Live comparisons require separate authorization and controlled test credentials. The live branch waits for explicit release by a two-seat driver and cancels the experiment at 106 seconds, leaving a two-second measurement margin. Keep all provider credentials, media, test links and raw telemetry private.

## E — decoded control with audio as the master clock

This diagnostic tests whether waiting for the local PCM sender can prevent a persistent picture lead after an audio stall. It uses the [audio master clock principle from FFplay](https://ffmpeg.org/ffplay.html#Advanced-options) with the existing Agora counters. It is a departure from [send_mp4](https://github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/blob/v2.4.20/go_sdk/examples/send_mp4/send_mp4.go#L155-L241). It keeps A's two workers, decoded pictures and audio pushes. Only the picture call waits for the local sent count to cover its source PTS, excluding outstanding neutral blocks. There is no fixed offset, accelerated playback or frame dropping. This can turn an audio outage into a visible hold.

After running the disconnected preparation above, run `bash /rtc/experiment-193/clock-check.sh` in the same builder. It holds the 201st audio block until second five in both arms. A should reproduce a multi-second picture lead. E should complete all 144 picture calls without submitting ahead of the local audio counter. Each checks for a clean terminal state and a complete PCM drain. The hold is disabled in live runs.

The counter measures local transmission, not playback on a receiver. Waiting for that counter makes the submission bound structural. It does not bound encoder, network or receiver delay. Only continuous 48 kHz mono audio from zero is supported. Authored gaps, early audio EOF, controls, interruption budgets and recovery would require separate validation. This test-only hook cannot be selected by production Rooms.

For per-call timing, task states and an independent wakeup trace, see the [disconnected diagnostics](trace/README.md).
