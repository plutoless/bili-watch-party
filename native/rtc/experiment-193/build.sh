#!/bin/bash
set -eu
cd /build/publisher
export LD_LIBRARY_PATH=/input/sdk/agora_sdk CGO_ENABLED=1 CC=gcc-12 GOTOOLCHAIN=local GOPROXY=off GOCACHE=/build/cache
cp /rtc/inputs/publisher/{raw_media,room_buffer}.go .
cp /rtc/experiment-193/compare_test.go .
sed -i '/media.video.err = readRawVideo(ctx, source, pictures, plan, targetPTS, videoSeekPTS)/c\        if direct193 { media.video.err = readDirect193(ctx,source,pictures,plan) } else { media.video.err = readRawVideo(ctx, source, pictures, plan, targetPTS, videoSeekPTS) }' raw_media.go
sed -i '/due, ok := epoch.deadlineAt(max(f.pts, epoch.firstDecodeUS))/c\        stamp:=f.pts; if direct193 \&\& f.kind == 86 { stamp=f.aux; f.color=nil }; due,ok:=epoch.deadlineAt(max(stamp,epoch.firstDecodeUS))' room_buffer.go
grep -q readDirect193 raw_media.go
grep -q 'stamp=f.aux' room_buffer.go
go test -c -ldflags='-s -w' -tags agora_native,raw_opening_trial,bili_decoded_production -o compare .
cp compare video hold.264 ../bundle/reader /out/
