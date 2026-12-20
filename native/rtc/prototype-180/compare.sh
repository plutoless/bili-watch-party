#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
sdk=$(cd "${1:?verified sdk directory}" && pwd -P)
image=${2:?local AMD64 toolchain image}
test "${sdk##*/}" = sdk
(cd "$sdk/.." && shasum -a 256 -c "$here/../recipe/AGORA-INPUT-SHA256SUMS" >/dev/null)
ref=$(mktemp -d)
trap 'rm -f "$ref/sample.go"; rmdir "$ref"' EXIT
url=https://raw.githubusercontent.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/7d2a351ec2b789a63e0e0e31c9df8ec7b0142a81/go_sdk/examples/send_recv_yuv_pcm/send_recv_yuv_pcm.go
curl -qfsSL --proto '=https' --max-time 45 "$url" -o "$ref/sample.go"
docker run --rm --platform linux/amd64 --network none --init --pull never \
 --tmpfs /build:rw,exec,uid=1000,gid=1000,size=2g \
 -v "$sdk:/input/sdk:ro" -v "$here/../recipe:/recipe:ro" -v "$here:/probe:ro" \
 -v "$ref/sample.go:/reference.go:ro" --entrypoint bash "$image" /probe/build.sh compare "${3:-}"
