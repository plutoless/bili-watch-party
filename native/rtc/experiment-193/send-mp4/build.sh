#!/bin/bash
# Isolated Linux AMD64 builder. Read the README for the read-only inputs.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cd /build
cp /sample/{decode_media.c,decode_media.h,send_mp4.go} .
check_source() {
  [[ "$(git hash-object "$1")" = "$2" ]] || { echo "Unexpected Agora sample: $1" >&2; exit 1; }
}
check_source decode_media.c b77f3d1b6d9edf8c9055af7d802f8888ec7495c5
check_source decode_media.h 3851dd6ee0d39a20d271cba9812ef059ce8059f2
check_source send_mp4.go 735ac93be6beb53f9d090ed18c0085afe4c99502
git apply --unidiff-zero --whitespace=nowarn "$here/sample.patch"
cp "$here/adapter.go.txt" adapter.go
cp "$here/../../recipe/publisher.go.mod" go.mod
export LD_LIBRARY_PATH=/input/sdk/agora_sdk CGO_ENABLED=1 CC=gcc-12 GOTOOLCHAIN=local GOPROXY=off GOCACHE=/build/cache
case "${ARM:-C}" in
  C) tags= ;;
  D)
    git apply --unidiff-zero "$here/transcode.patch"
    tags=avcodec
    ;;
  *) echo "Expected ARM=C or ARM=D" >&2; exit 1 ;;
esac
go build -tags "$tags" -ldflags='-s -w' -o mp4 .
