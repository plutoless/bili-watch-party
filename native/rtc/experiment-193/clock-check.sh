#!/bin/bash
# Use the six-second generated fixture and compiled sender from offline.sh.
set -euo pipefail
cd /build/publisher
export LD_LIBRARY_PATH=/input/sdk/agora_sdk LIVE=no STALL_PCM=yes
for mode in A E; do
  ARM="$mode" ./compare -test.run '^TestComparison193$' -test.v -test.timeout=30s > "clock-$mode.log"
  awk -v mode="$mode" '
    /^AB clock / {
      lead = $5 - $6
      if (lead > peak) peak = lead
      if (lead < low) low = lead
      if (frames && $4 - prev > gap) gap = $4 - prev
      prev = $4
      ++frames
    }
    END {
      printf "%s: %d pictures, lead [%d, %d] us, max interval %d us\n", mode, frames, low, peak, gap
      if (frames != 144 || (mode == "A" && peak < 2000000) || (mode == "E" && peak > 0)) exit 1
    }
  ' "clock-$mode.log"
done
