#!/usr/bin/env bash
set -euo pipefail
cd /build
export LD_LIBRARY_PATH=/build/sdk/agora_sdk
profiles=(sample primed timed follow)
for rep in 1 2 3; do
 k=0
 for event in normal video300 video500 repeated audio250; do
  for j in 0 1 2 3; do
   timeout 12 ./probe reference "${profiles[$(((j+k+rep-1)%4))]}" "$event" "$rep"
  done
  k=$((k+1))
 done
done
