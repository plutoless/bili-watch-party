#!/usr/bin/env bash
set -euo pipefail
work=/build
cd "$work"
mkdir -p go-cache mod gopath tmp zig-local zig-global
if [[ ! -d sdk ]]; then cp -R /input/sdk sdk; chmod -R u+w sdk; fi
cp /probe/evidence.go.txt sdk/go_sdk/rtc/zz_probe.go
cp /probe/main.go /probe/controls.go .
if [[ ${1:-} == compare ]]; then bash /probe/reference-build.sh; fi
sed 's|/input/sdk|/build/sdk|' /recipe/publisher.go.mod > go.mod
sed -n '/^go_command() {/,/^}/p' /recipe/build-source-only.sh > go_command.sh
source ./go_command.sh
go_command build -mod=mod -trimpath -buildvcs=false -o /build/probe .
if [[ ${1:-} == compare ]]; then
  bash /probe/reference-run.sh
  if [[ ${2:-} == profile ]]; then bash /probe/sample-profile.sh; fi
  exit 0
fi
LD_LIBRARY_PATH=/build/sdk/agora_sdk timeout 260 ./probe "$@"
