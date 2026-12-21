# Disconnected C++ comparison for #193

This throwaway prototype asks whether eliminating Go and cgo prevents queued
PCM after a delayed push. It links directly to the Linux AMD64 Agora library
bundled with Go SDK v2.4.20. It uses [Agora's C++ sender and track APIs](https://github.com/AgoraIO/docs-portal/blob/main/content/docs/en/realtime-media/rtc-server-sdk/build/build-core-media-features/send-receive-media-streams.mdx)
and separate audio and video threads. It never connects to a channel.

Use the [existing disconnected builder](../README.md) with g++-12 installed,
network disabled and an empty working directory with 2 GiB free. Run
`bash /rtc/experiment-193/cpp/run.sh`. Optionally pass a private 50 s
[Go E trace](../trace/README.md) as the only argument. Keep all generated
files private. Only relative audio call times are extracted for replay.

- The six-second control uses the same synthetic 720p24 source recipe as the
  Go experiment. The hold delays block 201 until second five. The long control
  consumes 50 seconds of synthetic input. Replay uses the same long input and
  treats the recorded start time of each audio call as its earliest send time.
  It does not reproduce the original machine's CPU contention or SDK waits.
- The media is decoded before measurement. Each PCM block is 480 mono samples
  at 48 kHz. The last partial block is zero padded. Video is I420. The 10 ms
  send delay, audio buffer limit and encoder settings match the Go control.
  Both use the experimental E picture gate based on locally sent PCM, with
  neutral blocks excluded. This gate is specific to continuous input from zero.
- The optional resume modes are an experiment of our own. If the next 10 ms
  block is already due when the current call begins, shift future audio
  deadlines forward by the lateness. Video still waits on the sent count.
  There is no Room clock, control handling, live delivery or receiver here.
- CALL fields are lane, source PTS, earliest release, actual start, return
  (all microseconds relative to the run), result, queue depth, sent count
  excluding neutral audio, dropped blocks and the time the input was ready.
  Queue and drop columns apply
  only to audio. The script samples block one and every tenth block to match
  Go. The last sample precedes the final drain. Require process success and
  a PASS footer, which checks all calls and complete audio consumption.
  These counters cannot measure receiver lip sync or spontaneous host stalls.

See the [matched sender check](matched/README.md) for unforced runs with a common decoder.
