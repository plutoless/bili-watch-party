#!/bin/bash
# Run inside the pinned, disconnected AMD64 builder with empty /build and /out.
set -euo pipefail
cd /build
mkdir sdk bundle publisher
cp -R /input/sdk/. sdk/
chmod -R u+w sdk
cp /rtc/inputs/publisher/room_pcm.go.txt sdk/go_sdk/rtc/room_pcm.go
cp /rtc/agora-comparison/stats.go.txt sdk/go_sdk/rtc/comparison_stats.go
gcc-12 -O2 -std=c11 -Wall -Wextra -Werror $(pkg-config --cflags libavformat libavcodec libavutil libswresample) \
  /rtc/inputs/native/timed-reader.c $(pkg-config --libs libavformat libavcodec libavutil libswresample) -o bundle/reader
node /rtc/recipe/production-pins.mjs build /rtc/inputs /build
cp /rtc/inputs/publisher/*.go bundle/raw-profile.json /rtc/witness-116/plan/{audio_continuity_test.go,neutral_test.go} publisher/
sed 's|/input/sdk|/build/sdk|' /rtc/recipe/publisher.go.mod > publisher/go.mod
bash /rtc/experiment-193/fixture.sh
bash /rtc/experiment-193/build.sh
cd publisher
for arm in A B; do
  LD_LIBRARY_PATH=/input/sdk/agora_sdk ARM=$arm LIVE=no ./compare -test.run '^TestComparison193$' -test.v -test.timeout=40s
done
