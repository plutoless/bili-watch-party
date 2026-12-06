#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $(uname -sm) == 'Linux x86_64' && $(id -u):$(id -g) == 1000:1000 ]]
cd /scratch
printf '{"kind":"phase","phase":"fixture"}\n'
/bin/bash /plan/fixture.sh /scratch/synthetic.mp4
printf '{"kind":"phase","phase":"component"}\n'
exec timeout --signal=TERM --kill-after=3s 28s /usr/local/bin/node /plan/driver.mjs "$1"
