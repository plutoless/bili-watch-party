#!/bin/bash
# Use an empty writable directory in the disconnected Linux builder.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
export LD_LIBRARY_PATH=/input/sdk/agora_sdk
bash "$here/build.sh"
for seconds in 6 54; do
  if [[ $seconds == 6 ]]; then name=short; cap=6.1; else name=long; cap=50; fi
  ffmpeg -nostdin -v error -f lavfi -i "testsrc2=size=1280x720:rate=24:duration=$seconds" \
    -f lavfi -i "sine=frequency=400:sample_rate=44100:duration=$seconds" \
    -c:v libx264 -g 48 -bf 3 -threads 2 -pix_fmt yuv420p -color_primaries bt709 \
    -color_trc bt709 -colorspace bt709 -preset veryfast -c:a aac -movflags +faststart "$name.mp4"
  ffmpeg -nostdin -v error -i "$name.mp4" -t "$cap" -ar 48000 -ac 1 -f s16le "$name.pcm" \
    -t "$cap" -threads 3 -pix_fmt yuv420p -f rawvideo "$name.i420"
done
modes=(normal hold resume-hold long)
if [[ $# == 1 ]]; then
  node "$here/../trace/check.mjs" "$1" --50s
  node --input-type=module - "$1" <<'JS' > deadlines.us
import {readFileSync} from 'node:fs';
const rows = readFileSync(process.argv[2], 'utf8').split('\n')
  .filter(l => l.startsWith('TRACE193 ')).map(l => JSON.parse(l.slice(9)));
const {origin} = rows.find(r => r.kind === 'run');
const audio = rows.filter(r => r.kind === 'audio').slice(0,5000);
if (audio.length !== 5000 || !audio.every((r,i) => r.pts === i*10000)) throw Error('need continuous PCM');
for (const r of audio) console.log(Math.max(r.pts,r.begin-origin));
JS
  modes+=(replay resume-replay)
elif [[ $# != 0 ]]; then exit 2; fi
for mode in "${modes[@]}"; do
  timeout -k 2 70 ./sender "$mode" >"$mode.log"
  grep "^PASS,$mode," "$mode.log"
  awk -F, '$1=="CALL" && $2=="a" {
    n++
    if (n==1 || n%10==0) {last=$8; if (last>peak) peak=last}
    if ($6-$5>50000) slow++
  } END {printf "Sampled PCM queue peak %d ms, last %d ms, audio calls over 50 ms %d\n",peak*10,last*10,slow}' "$mode.log"
done
