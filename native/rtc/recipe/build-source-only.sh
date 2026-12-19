#!/usr/bin/env bash
# Run inside the approved native Bookworm builder. Inputs are sealed and mounted read-only.
set -euo pipefail
umask 077
[[ $(uname -sm) == 'Linux x86_64' && $(id -u):$(id -g) == 1000:1000 ]]
[[ $(go version) == 'go version go1.27.4 linux/amd64' && $(zig version) == '0.15.2' ]]
[[ $(getconf GNU_LIBC_VERSION) == 'glibc 2.36' && $(gcc-12 -dumpfullversion) == '12.2.0' ]]
[[ $(node -p '[process.platform, process.arch, process.version, process.versions.modules, process.versions.napi].join("/")') == 'linux/x64/v24.23.0/137/10' ]]
only_loopback_up() {
  local flags_file flags seen_loopback=0
  for flags_file in "$1"/*/flags; do
    IFS= read -r flags < "$flags_file" || return 1
    [[ $flags =~ ^0x[[:xdigit:]]{1,8}$ ]] || return 1
    if (( flags & 1 )); then
      [[ $flags_file == "$1/lo/flags" ]] || return 1
      seen_loopback=1
    fi
  done
  (( seen_loopback == 1 ))
}
only_loopback_up /sys/class/net || {
  printf '%s\n' 'Expected loopback to be the only administratively up interface.' >&2
  exit 1
}
cd /input
[[ -z $(find . ! -type f ! -type d -print -quit) ]]
diff -u <(cut -c67- /recipe/BILI-SOURCE-ONLY-SHA256SUMS /recipe/AGORA-INPUT-SHA256SUMS | LC_ALL=C sort) \
  <(find . -type f -printf '%P\n' | LC_ALL=C sort)
{
  sha256sum --strict -c /recipe/BILI-SOURCE-ONLY-SHA256SUMS
  sha256sum --strict -c /recipe/AGORA-INPUT-SHA256SUMS
} > /output/input-verification.txt
for package in ffmpeg libavformat59 libavcodec59 libavutil57 libswresample4 \
               libavformat-dev libavcodec-dev libavutil-dev libswresample-dev; do
  [[ $(dpkg-query -W -f='${Version}' "$package") == '7:5.1.9-0+deb12u1' ]]
done
[[ $(dpkg-query -W -f='${Version}' libc6) == "$(dpkg-query -W -f='${Version}' libc6-dev)" ]]
test -f /usr/local/include/node/node_api.h
work=/build/work
mkdir -p "$work"/{go-cache,mod,gopath,tmp,zig-local,zig-global}
mkdir /output/bundle
libs=(libavformat libavcodec libavutil libswresample)
gcc-12 -O2 -std=c11 -Wall -Wextra -Werror $(pkg-config --cflags "${libs[@]}") \
  native/timed-reader.c $(pkg-config --libs "${libs[@]}") -o /output/bundle/reader
gcc-12 -O2 -D_GNU_SOURCE -std=c11 -Wall -Wextra -Werror -shared -fPIC \
  -I/usr/local/include/node native/clock-binding.c -o /output/bundle/clock-binding.node
vendor=(libagora_rtc_sdk.so libagora-fdkaac.so libagora-ffmpeg.so libagora-soundtouch.so libaosl.so)
for name in "${vendor[@]}"; do
  cp "/input/sdk/agora_sdk/$name" /output/bundle/
done
node /recipe/production-pins.mjs build /input /output
# Extend a private build copy of the verified SDK with the local track adapter.
mkdir -p "$work/sdk"
cp -R /input/sdk/. "$work/sdk/"
chmod u+w "$work/sdk/go_sdk/rtc"
cp /input/publisher/room_pcm.go.txt "$work/sdk/go_sdk/rtc/room_pcm.go"
go_command() {
  env -i PATH="$PATH" GOOS=linux GOARCH=amd64 GOAMD64=v1 CGO_ENABLED=1 GOTOOLCHAIN=local GOENV=off \
    GOPROXY=off GOSUMDB=off GOWORK=off GOCACHE="$work/go-cache" GOMODCACHE="$work/mod" \
    GOPATH="$work/gopath" TMPDIR="$work/tmp" ZIG_LOCAL_CACHE_DIR="$work/zig-local" \
    ZIG_GLOBAL_CACHE_DIR="$work/zig-global" CC="$(command -v zig) cc -target x86_64-linux-gnu.2.31" go "$@"
}
cp -R /input/publisher "$work/publisher"
chmod -R u+w "$work/publisher"
sed "s|=> /input/sdk$|=> $work/sdk|" /recipe/publisher.go.mod > "$work/publisher/go.mod"
cd "$work/publisher"
cp /output/bundle/raw-profile.json raw-profile.json
go_command build -trimpath -buildvcs=false -mod=mod -tags agora_native,raw_opening_trial,bili_decoded_production -o /output/bundle/publisher .
for file in /output/bundle/{publisher,reader,clock-binding.node}; do
  LC_ALL=C readelf -h "$file" > "/output/$(basename "$file").elf.txt"
  rg -q 'Machine:.*X86-64' "/output/$(basename "$file").elf.txt"
  LC_ALL=C readelf -l -d -V "$file" >> "/output/$(basename "$file").elf.txt"
done
rg -q 'Requesting program interpreter: /lib64/ld-linux-x86-64.so.2' /output/publisher.elf.txt
rg -q 'NEEDED.*\[libagora_rtc_sdk.so\]' /output/publisher.elf.txt
node /recipe/production-pins.mjs seal /input /output
chmod 0444 /output/bundle/*
chmod 0555 /output/bundle/{publisher,reader} /output/bundle
sha256sum /output/bundle/runtime.json
