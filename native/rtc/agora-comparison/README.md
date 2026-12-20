# Independent Room sender measurements

Run the production Room publisher with the disconnected SDK. The historical [#190 comparison](https://github.com/plutoless/bili-watch-party/pull/190) and [its runnable sources](https://github.com/plutoless/bili-watch-party/tree/a7b52d0641b156d61725facd9692a24bedb26b19/native/rtc/agora-comparison) preserve the previous baseline and candidate. This runner uses the current production inputs directly.

## What matches Agora

The reference is [send_recv_yuv_pcm in v2.4.20](https://github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/blob/v2.4.20/go_sdk/examples/send_recv_yuv_pcm/send_recv_yuv_pcm.go#L245-L276). One worker per track dequeues in order and pushes on the same connection with a zero capture timestamp. A delayed video read or send cannot hold up audio. Late pictures are submitted in order, including bursts. There is no picture coverage gate, PCM reserve, catch-up skip or clock correction.

The Room plays files. Source timestamps supply the cadence that callbacks provide in the example. The publisher uses Room H.264 and 48 kHz mono PCM, with the existing decoder queues and authorization checks. Both workers join at commands and EOF. A local track counter confirms the submitted audio tail at those boundaries. It never decides when to send a frame. A backlog can therefore delay a control acknowledgement.

## Run

Use the pinned Linux AMD64 Bookworm toolchain and a verified SDK tree. From this directory run the following commands with an empty scratch path and a locally available toolchain image.

```sh
python3 ../recipe/acquire-agora.py /path/to/scratch/sdk
./run.sh /path/to/scratch/sdk "$TOOLCHAIN_IMAGE"
```

The runner checks SDK hashes, disables networking, compiles the production senders and runs Room tests with a virtual clock. It also runs nine fresh disconnected SDK processes. Each uses a synthetic two-second 720p30 sequence and 200 PCM blocks. No channel or credentials are used.

- Normal playback provides a control for timing noise.
- A read stall withholds the picture due at 500 ms until one second after the start.
- A slow return delays the result of the already accepted 500 ms picture by 500 ms, outside the SDK.

Compare the local mixer's missed ticks (10 ms each), maximum picture submission interval, submission count in the first 100 ms of recovery, and encoded frame count. The latter is sampled 180 ms after playback. A successful push does not establish encoding or reception. The test cannot establish what either seat heard, reproduce an internal SDK lock or identify the cause of a production freeze.

These measurements cover local SDK behavior only. The runner does not qualify a release, exercise live authorization or replace the release stall and recovery tests.
