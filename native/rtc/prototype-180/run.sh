#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
sdk=$(cd "${1:?verified sdk}" && pwd -P)
image=${2:?project AMD64 toolchain image}
shift 2
test "${sdk##*/}" = sdk
(cd "$sdk/.." && shasum -a 256 -c "$here/../recipe/AGORA-INPUT-SHA256SUMS" >/dev/null)
docker run --rm --platform linux/amd64 --network none --init --pull never \
 --tmpfs /build:rw,exec,uid=1000,gid=1000,size=2g \
 -v "$sdk:/input/sdk:ro" -v "$here/../recipe:/recipe:ro" -v "$here:/probe:ro" \
 --entrypoint bash "$image" /probe/build.sh "$@"
