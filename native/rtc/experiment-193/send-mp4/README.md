# Arm C — the Agora MP4 file sender

This isolated executable tests continuous playback from zero. It has no production entry point. It builds from [Agora Go v2.4.20 send_mp4](https://github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/tree/v2.4.20/go_sdk/examples/send_mp4). The builder checks the three upstream Git blob IDs before applying the experiment patch. There is no copy of the SDK or private media here.

## What runs

The [original packet loop](https://github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/blob/v2.4.20/go_sdk/examples/send_mp4/send_mp4.go#L155-L241) owns both tracks. It uses the file's packet order, first PTS, initial 50 ms sleep and single 30 ms sleep when a packet is ahead. It retains the sample's H.264 Annex B conversion, key/delta flags, zero frame rate and time fields, congestion control, target bitrate, AI Server scenario, default audio profile and missing-capability callback. PTS and DTS in the trace are observations only. No Room workers, extra playback clock, offset or drop policy run after release.

The [Go binding](https://github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/blob/v2.4.20/go_sdk/rtc/rtc_connection.go#L1295-L1306) rejected every unmodified 1,024-sample AAC block in the 44.1 kHz stereo control. The patch requests mono signed 16-bit 48 kHz output, uses the sample count actually returned by the resampler, and drains its tail. The adapter submits complete 960-byte blocks synchronously, carries any remainder across packets and zero-pads only the final partial block. The offline PCM digest excludes padding.

The harness replaces the sample's CLI credentials, logs and interrupt handling. Offline it skips joining. In the authorized live check a short-lived publisher token arrives over stdin. A neutral black keyframe and silence precede release by the two-seat driver. The live run stops at 106 seconds. The last four fields of each audio trace record are unavailable (-1). A successful exit verifies local calls only. It cannot certify remote playback, dialogue integrity, Room controls, recovery or safe deployment.

## Reproduce without a channel

Use an isolated Linux AMD64 toolchain with networking disabled, Go 1.27.4, gcc-12, Git, pkg-config, FFmpeg 5.1 with x264 and Opus, and the development packages for libavformat, libavcodec, libavutil, libswresample and libswscale. Supply an empty writable directory at `/build` and these read-only mounts.

| Path | Input |
|---|---|
| `/rtc` | This branch's `native/rtc` directory |
| `/input/sdk` | The project's pinned Go SDK including native libraries under `agora_sdk` |
| `/sample` | Upstream v2.4.20 `go_sdk/examples/send_mp4` directory with the original Go, C and header files |

Run `bash /rtc/experiment-193/send-mp4/offline.sh`. It builds the patched example and checks four generated H.264 fixtures with reordered frames. The checks compare unpadded PCM and compressed Annex B payloads with independent FFmpeg outputs, check the final padding length and verify accepted audio and video counts. The inputs are 6 s and 4 s stereo AAC at 44.1 kHz, 4 s mono AAC at 48 kHz and 4 s mono Opus at 48 kHz. No viewer access, provider credentials or customer files are needed.

See [#193](https://github.com/plutoless/bili-watch-party/issues/193) for the separate live measurements and decision.
