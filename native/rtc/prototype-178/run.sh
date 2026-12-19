#!/usr/bin/env bash
# Disposable offline probe. Supply a directory named sdk and the project's local toolchain image.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
sdk=$(cd "${1:?pass pinned sdk directory}" && pwd)
image=${2:?pass local AMD64 toolchain image}
test "${sdk##*/}" = sdk
mode=${3:-interrupt}
[[ "$mode" == interrupt || "$mode" == continuity ]]
(cd "$sdk/.." && shasum -a 256 -c "$here/../recipe/AGORA-INPUT-SHA256SUMS" >/dev/null)
docker run --rm --platform linux/amd64 --network none --init --pull never \
  --tmpfs /build:rw,exec,uid=1000,gid=1000,size=2g \
  -v "$sdk:/input/sdk:ro" -v "$here/../recipe:/recipe:ro" -v "$here:/probe:ro" \
  -e PROBE_MODE="$mode" --entrypoint bash "$image" -ec '
set -eu
work=/build
cd "$work"
mkdir -p go-cache mod gopath tmp zig-local zig-global
cp -R /input/sdk sdk
chmod -R u+w sdk
cp /probe/evidence.go.txt sdk/go_sdk/rtc/zz_probe.go
if [[ $PROBE_MODE == continuity ]]; then
  cp /probe/continuity/main.go .
else
  cp /probe/main.go .
fi
sed "s|/input/sdk|/build/sdk|" /recipe/publisher.go.mod > go.mod
sed -n "/^go_command() {/,/^}/p" /recipe/build-source-only.sh > go_command.sh
source ./go_command.sh
go_command build -mod=mod -trimpath -buildvcs=false -o /build/probe .
if [[ $PROBE_MODE == continuity ]]; then
  LD_LIBRARY_PATH=/build/sdk/agora_sdk timeout 60 ./probe
  exit 0
fi
for run in 1 2 3; do
  LD_LIBRARY_PATH=/build/sdk/agora_sdk timeout 30 ./probe
done'
