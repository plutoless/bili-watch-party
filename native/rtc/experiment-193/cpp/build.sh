#!/bin/sh
set -eu
sdk=/input/sdk/agora_sdk
g++-12 -std=c++17 -O2 -Wall -Wextra -Werror -pthread -isystem "$sdk/include" \
    "$(dirname "$0")/sender.cpp" -L"$sdk" -Wl,-rpath-link,"$sdk" -lagora_rtc_sdk -o sender
