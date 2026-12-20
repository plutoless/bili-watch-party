# Independent Room sender comparison

This is the offline comparison for [#189](https://github.com/plutoless/bili-watch-party/issues/189). The baseline uses the current Room publisher. The candidate redirects Room playback and disables the timestamp fallback for those workers in a temporary copy of the same publisher. Both run the same Release-authorized playback loop, connection wrapper, Room controls and decoder queues. The harness starts immediately after authorization with synthetic media. The production build never includes the comparison directory.

## What matches Agora

The reference is [send_recv_yuv_pcm in v2.4.20](https://github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/blob/v2.4.20/go_sdk/examples/send_recv_yuv_pcm/send_recv_yuv_pcm.go#L245-L276). One worker per track dequeues in order and pushes on the same connection with a zero capture timestamp. A delayed video read or send cannot hold up audio. Late pictures are submitted in order, including bursts. There is no picture coverage gate, PCM reserve, catch-up skip or clock correction.

The Room plays files. Source timestamps supply the cadence that callbacks provide in the example. The candidate uses Room H.264 and 48 kHz mono PCM, with the existing decoder queues and authorization checks. Both workers join at commands and EOF. A local track counter confirms the submitted audio tail at those boundaries. It never decides when to send a frame. A backlog can therefore delay a control acknowledgement.

## Run

Use the pinned Linux AMD64 Bookworm toolchain and a verified SDK tree. From this directory run the following commands with an empty scratch path and a locally available toolchain image.

```sh
python3 ../recipe/acquire-agora.py /path/to/scratch/sdk
./run.sh /path/to/scratch/sdk "$TOOLCHAIN_IMAGE"
```

The runner checks SDK hashes, disables networking, builds the candidate publisher and runs Room tests with a virtual clock. It also runs 18 fresh disconnected SDK processes. Each uses a synthetic two-second 720p30 sequence and 200 PCM blocks. No channel or credentials are used.

- Normal playback provides a control for timing noise.
- A read stall withholds the picture due at 500 ms until one second after the start.
- A slow return delays the result of the already accepted 500 ms picture by 500 ms, outside the SDK.

Compare the local mixer's missed ticks (10 ms each), maximum picture submission interval, submission count in the first 100 ms of recovery, and encoded frame count. The latter is sampled 180 ms after playback. A successful push does not establish encoding or reception. The test cannot establish what either seat heard, reproduce an internal SDK lock or identify the cause of a production freeze.

This build is for comparison only. It does not qualify a release, exercise live authorization or replace the release stall and recovery tests.
