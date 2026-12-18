#!/usr/bin/env bash
# Use the existing Linux amd64 RTC toolchain and an acquired, sealed SDK directory.
set -euo pipefail
cd "$(dirname "$0")"
sdk=$(cd "${1:?Pass the acquired sdk directory}" && pwd)
docker run --rm --network none --platform linux/amd64 \
  -v "$sdk:/input/sdk:ro" -v "$PWD:/probe:ro" \
  -v "$PWD/../recipe/AGORA-INPUT-SHA256SUMS:/pins:ro" \
  -w /input "${2:?Pass the local toolchain image}" bash -euc '
sha256sum --quiet --strict -c /pins
cd /tmp
lib=/input/sdk/agora_sdk
export LD_LIBRARY_PATH="$lib"
gcc-12 -O2 -std=gnu11 -Wall -Wextra -Werror -I"$lib/include/c/api2" -I"$lib/include/c/base" \
  /probe/fragment.c -o fragment -L"$lib" -lagora_rtc_sdk -laosl -lpthread
for mode in 0 1; do
  for n in 480 176 396 240; do timeout 10 ./fragment "$n" "$mode" 0; done
done
for n in 176 396; do timeout 10 ./fragment "$n" 0 1; done'
