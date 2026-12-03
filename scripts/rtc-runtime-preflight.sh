#!/usr/bin/env bash

# Use the selected release image without fetching or rebuilding it.
rtc_runtime_preflight() {
  "$@" run --pull never --rm --no-deps -T app node src/server.js --check-rtc-runtime "$RELEASE_SHA"
}
