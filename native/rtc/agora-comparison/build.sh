#!/usr/bin/env bash
# Run from run.sh in the pinned offline AMD64 toolchain.
set -euo pipefail
cd /build
mkdir sdk bundle baseline candidate
cp -R /input/sdk/. sdk/
chmod -R u+w sdk
cp /rtc/inputs/publisher/room_pcm.go.txt sdk/go_sdk/rtc/room_pcm.go
cp /rtc/agora-comparison/stats.go.txt sdk/go_sdk/rtc/comparison_stats.go
gcc-12 -O2 -std=c11 -Wall -Wextra -Werror $(pkg-config --cflags libavformat libavcodec libavutil libswresample) \
  /rtc/inputs/native/timed-reader.c $(pkg-config --libs libavformat libavcodec libavutil libswresample) -o bundle/reader
node /rtc/recipe/production-pins.mjs build /rtc/inputs /build
cp /rtc/inputs/publisher/*.go bundle/raw-profile.json /rtc/witness-116/plan/{audio_continuity_test.go,neutral_test.go} /rtc/agora-comparison/sdk_test.go baseline/
sed 's|/input/sdk|/build/sdk|' /rtc/recipe/publisher.go.mod > baseline/go.mod
cp baseline/* candidate/
cp /rtc/agora-comparison/independent*.go candidate/
(cd candidate && git apply --unidiff-zero /rtc/agora-comparison/candidate.patch)
export LD_LIBRARY_PATH=/input/sdk/agora_sdk CGO_ENABLED=1 CC=gcc-12 GOTOOLCHAIN=local GOPROXY=off GOCACHE=/build/cache
tags=agora_native,raw_opening_trial,bili_decoded_production
for variant in baseline candidate; do
  (cd "$variant"; go test -c -tags "$tags" -o compare.test .)
done
(cd candidate && go build -tags "$tags" -o publisher . && ./compare.test -test.run '^Test(Independent|AudioContinuityRoom(DualWatch|ReserveBlockedQuery)$)' -test.v -test.timeout=60s)
for repeat in 1 2 3; do
  for scenario in normal read return; do
    variants=(baseline candidate)
    if [[ $repeat == 2 ]]; then variants=(candidate baseline); fi
    for variant in "${variants[@]}"; do
      echo "run $repeat $scenario $variant"
      (cd "$variant"; SCENARIO="$scenario" ./compare.test -test.run '^TestOffline$' -test.v -test.timeout=30s)
    done
  done
done
