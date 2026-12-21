#!/bin/bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
bash "$here/build.sh"
cd /build
export LD_LIBRARY_PATH=/input/sdk/agora_sdk
for n in 4 6; do
  ffmpeg -nostdin -y -v error -f lavfi -i "testsrc2=s=1280x720:r=24:d=$n" \
    -f lavfi -i "sine=frequency=400:sample_rate=44100:duration=$n" \
    -threads 2 -c:v libx264 -g 48 -bf 3 -pix_fmt yuv420p -preset veryfast \
    -colorspace bt709 -color_primaries bt709 -color_trc bt709 \
    -c:a aac -ac 2 -movflags +faststart "aac$n.mp4"
done
ffmpeg -nostdin -y -v error -i aac4.mp4 -c:v copy -ar 48000 -ac 1 -c:a aac mono.mp4
ffmpeg -nostdin -y -v error -i aac4.mp4 -c:v copy -ar 48000 -ac 1 -c:a libopus -frame_duration 20 opus.mp4
unset LIVE
if [[ ${ARM:-C} == D && ${NEUTRAL:-yes} == yes ]]; then
  export NEUTRAL=yes
  ffmpeg -y -v error -f lavfi -i color=c=black:s=1280x720:r=30 -frames:v 1 -c:v libx264 \
    -threads 1 -pix_fmt yuv420p -preset ultrafast -tune zerolatency -f h264 hold.264
fi
for source in aac6.mp4 aac4.mp4 mono.mp4 opus.mp4; do
 label=$(basename "$source" .mp4)
 echo "Input $label"
 ffmpeg -nostdin -v error -i "$source" -map 0:a:0 -vn -ar 48000 -ac 1 -c:a pcm_s16le -f s16le - >ref.pcm
 pcm=$(sha256sum ref.pcm |cut -d' ' -f1)
 video=$(ffmpeg -nostdin -v error -i "$source" -map 0:v:0 -an -c:v copy -bsf:v h264_mp4toannexb -f h264 -|sha256sum|cut -d' ' -f1)
 echo "reference $pcm $video bytes=$(wc -c <ref.pcm)"
 timeout 30 ./mp4 "$source" >"$label.log" 2>&1 || { tail -18 "$label.log"; exit 1; }
 tail -7 "$label.log"
 grep -q "^HASH pcm=$pcm h264=$video " "$label.log"
 bytes=$(wc -c <ref.pcm)
 blocks=$(((bytes + 959) / 960))
 frames=$(ffprobe -v error -select_streams v:0 -count_packets -show_entries stream=nb_read_packets -of csv=p=0 "$source")
 grep -q "^AB done video=$frames audio=$blocks refusals=0 " "$label.log"
 grep -q " paddingBytes=$((blocks * 960 - bytes))$" "$label.log"
 grep -q '^PASS$' "$label.log"
done
