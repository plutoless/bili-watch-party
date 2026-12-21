#!/bin/sh
set -eu
case "$1" in gosend|cppsend) ;; *) exit 2;; esac
cp "/bench/$1" ./send
cp /bench/witness .
ffmpeg -nostdin -v error -threads 2 -i /media.mp4 -map 0:a:0 -t 50 -ac 1 -ar 48000 -f s16le long.pcm
test "$(wc -c < long.pcm)" = 4800000
mkfifo long.i420
ffmpeg -nostdin -y -v error -threads 2 -i /media.mp4 -map 0:v:0 -vf 'fps=24' -frames:v 1200 -threads 1 -pix_fmt yuv420p -f rawvideo long.i420 2>decode.log & decoder=$!
./witness "$$" >wakes & timer=$!
rc=0
timeout -k 2 70 ./send long >events 2>&1 || rc=$?
kill -TERM "$timer" 2>/dev/null || :
wait "$timer" || rc=4
if [ "$rc" != 0 ]; then kill "$decoder" 2>/dev/null || :; fi
wait "$decoder" || rc=5
grep -E '^(ORIGIN,|CALL,|PASS,|FAIL:|panic:)' events || true
cat wakes
if [ "$rc" != 0 ]; then echo "failed sender $rc" >&2; exit "$rc";fi
grep -q '^PASS,long,5000,1200,' events
