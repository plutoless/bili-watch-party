#!/usr/bin/env bash
# Separate compatibility check. Run after the matched Room-profile experiment.
set -euo pipefail
cd /build
work=/build
source ./go_command.sh
mkdir -p vendorcheck
cp main.go controls.go /probe/reference.go reference_workers.go vendorcheck/
cd vendorcheck
sed -i 's/const W, H = 1280, 720/const W, H = 640, 480/' main.go
sed -i \
 -e 's/rtc.AudioScenarioDefault/rtc.AudioScenarioAiServer/g' \
 -e 's/rtc.AudioProfileMusicStandard/rtc.AudioProfileDefault/g' \
 -e 's/rtc.VideoCodecTypeH264/rtc.VideoCodecTypeAv1/' \
 -e 's/Bitrate: -1, MinBitrate: -1, DegradePreference: rtc.DegradeDisabled/Bitrate: 1500, MinBitrate: 300, OrientationMode: rtc.OrientationModeAdaptive, DegradePreference: 0/' \
 -e 's/Buffer: pcm\[n\], SamplesPerChannel: 480, BytesPerSample: 2, Channels: 1, SamplesPerSec: 48000/Buffer: pcm[n][:320], SamplesPerChannel: 160, BytesPerSample: 2, Channels: 1, SamplesPerSec: 16000/' \
 reference.go
grep -q 'AudioScenarioAiServer' reference.go
grep -q 'SamplesPerSec: 16000' reference.go
grep -q 'W, H = 640, 480' main.go
grep -q 'VideoCodecTypeAv1' reference.go
go_command build -mod=mod -trimpath -buildvcs=false -o /build/profile .
export LD_LIBRARY_PATH=/build/sdk/agora_sdk SAMPLE_VIDEO_ONLY=1
for r in 1 2 3; do
 for event in normal video500; do
  timeout 12 /build/profile reference sample "$event" "$r"
 done
done
