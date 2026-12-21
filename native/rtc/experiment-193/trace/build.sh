#!/bin/bash
# Run after experiment-193/build.sh, with the same pinned toolchain.
set -euo pipefail
src=/rtc/experiment-193/trace
mkdir /build/trace
cd /build/trace
cp /build/publisher/{*.go,go.mod,raw-profile.json,reader} .
cp "$src"/{trace.go,sample.go,native.c,native.h} .
node "$src/prepare.mjs"
gcc-12 -std=c11 -O2 -Wall -Wextra -Werror "$src/witness.c" -o witness
export CGO_ENABLED=1 CC=gcc-12 GOTOOLCHAIN=local GOPROXY=off GOCACHE=/build/cache
go test -c -tags agora_native,raw_opening_trial,bili_decoded_production \
  -ldflags='-s -w -extldflags=-Wl,--wrap=agora_audio_pcm_data_sender_send,--wrap=agora_video_frame_sender_send' -o trace193 .
cp trace193 witness /out/
