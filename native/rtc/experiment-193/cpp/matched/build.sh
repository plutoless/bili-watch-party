#!/bin/bash
# Build in an empty, offline Linux AMD64 builder.
set -euo pipefail
src=/rtc/experiment-193
mkdir /build/matched
cd /build/matched
cp -R /input/sdk /build/sdk
chmod -R u+w /build/sdk
cp /rtc/agora-comparison/stats.go.txt /build/sdk/go_sdk/rtc/comparison_stats.go
sed 's|/input/sdk|/build/sdk|' /rtc/recipe/publisher.go.mod > go.mod
cp "$src/cpp/matched/control.go.txt" matched.go
export LD_LIBRARY_PATH=/input/sdk/agora_sdk CGO_ENABLED=1 CC=gcc-12 GOTOOLCHAIN=local GOPROXY=off GOCACHE=/build/cache
go build -ldflags="-s -w" -o /out/gosend matched.go
go vet matched.go
bash "$src/cpp/build.sh"
cp sender /out/cppsend
gcc-12 -std=c11 -O2 -Wall -Wextra -Werror "$src/trace/witness.c" -o /out/witness
cp "$src/cpp/matched/run.sh" /out/run
chmod 555 /out/{run,cppsend,gosend,witness}
