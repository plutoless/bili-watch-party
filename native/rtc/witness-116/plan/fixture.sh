#!/usr/bin/env bash
set -euo pipefail
umask 077
output=$1
[[ ! -e $output ]]
ffmpeg -nostdin -hide_banner -loglevel error -xerror -filter_threads 1 \
  -f lavfi -i 'testsrc2=size=852x480:rate=30000/1001' \
  -f lavfi -i 'sine=frequency=440:sample_rate=48000' \
  -vf 'trim=end_frame=48,setpts=PTS-STARTPTS,setsar=1/1' \
  -af 'atrim=end_sample=77824,asetpts=PTS-STARTPTS' \
  -map 0:v -map 1:a -c:v libx264 -threads:v 1 -pix_fmt yuv420p \
  -g 48 -bf 0 -sc_threshold 0 -color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv \
  -c:a aac -b:a 96000 -ac 1 -ar 48000 -video_track_timescale 30000 -movflags +faststart \
  -f mp4 "$output"
chmod 0400 "$output"
