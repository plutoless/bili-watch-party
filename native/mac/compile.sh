#!/usr/bin/env bash
set -euo pipefail
[[ $(uname -m) == aarch64 && $(node -v) == v24.24.0 ]]
mkdir -p /output/bundle
# Transform the private build copy only. Keep the VPS recipe and pins sealed.
sed -i -e "s/x64/arm64/g" -e 's/24.23.0/24.24.0/g' -e '/process.arch/d' -e '/ld-linux/d' production-pins.mjs
sed -i 's/24.23.0/24.24.0/g' profile.mjs
libs=(libavformat libavcodec libavutil libswresample)
gcc-12 -O2 -std=c11 -Wall -Wextra -Werror $(pkg-config --cflags "${libs[@]}") \
  native/timed-reader.c $(pkg-config --libs "${libs[@]}") -o /output/bundle/reader
gcc-12 -O2 -D_GNU_SOURCE -std=c11 -Wall -Wextra -Werror -shared -fPIC \
  -I/usr/local/include/node native/clock-binding.c -o /output/bundle/clock-binding.node
vendor=(libagora_rtc_sdk.so libagora-fdkaac.so libagora-ffmpeg.so libagora-soundtouch.so libaosl.so)
for name in "${vendor[@]}"; do
  cp "/input/sdk/agora_sdk/$name" /output/bundle/
done
node production-pins.mjs build /input /output
cp publisher/room_pcm.go.txt sdk/go_sdk/rtc/room_pcm.go
cp lease.go.txt publisher/lease.go
git apply --unidiff-zero -p0 progress.patch
cp publisher.go.mod publisher/go.mod
cp /output/bundle/raw-profile.json publisher/
sed -i '1s/&& amd64 /\&\& arm64 /' publisher/decoded_production.go
sed -i '/func .*enterSendLocked(slot .* bool {/a\  if !macCurrent() { return false }' publisher/native_connection.go
grep -q '!macCurrent()' publisher/native_connection.go
(cd publisher && GOPROXY=off go build -trimpath -buildvcs=false -tags agora_native,raw_opening_trial,bili_decoded_production -o /output/bundle/publisher .)
node production-pins.mjs seal /input /output
chmod -R a-w /output/bundle
cat /output/runtime.sha256
