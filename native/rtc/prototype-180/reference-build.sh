#!/usr/bin/env bash
# Extract the upstream workers in temporary build storage only.
set -euo pipefail
cd /build
echo 'ec38f7406eb24595e6b55b7447da6b85282d25ac9eb04b3be8c1aff853874b9e  /reference.go' | sha256sum -c -
{
  echo 'package main'
  echo 'import ("fmt"; agoraservice "github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/v2/go_sdk/rtc";"sync")'
  sed -n '16,33p' /reference.go
  echo 'func runReference(con *observedSender, pcmQueue, yuvQueue *agoraservice.Queue, wg *sync.WaitGroup){'
  sed -n '246,276p' /reference.go | sed '2s/!\*bStop/con.audioN < len(pcm)/;18s/!\*bStop/con.videoN < len(yuv)/;s/go audioRoutine()/go func(){defer wg.Done();audioRoutine()}()/;s/go videoRoutine()/go func(){defer wg.Done();videoRoutine()}()/'
  echo '}'
} > reference_workers.go
cp /probe/reference.go .
sed -i '/^func main() {$/a\ if len(os.Args)>1 \&\& os.Args[1]=="reference" {compareExample();return}' main.go
