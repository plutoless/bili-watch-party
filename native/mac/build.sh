#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
archive() {
  local file="$dir/$1.zip"
  if [[ -n ${MAC_SDK_DIR:-} ]]; then cp "$MAC_SDK_DIR/$1.zip" "$file"; else curl -fsSL --proto '=https' --proto-redir '=https' "$2" -o "$file"; fi
  echo "$3  $file" | shasum -a 256 -c -
  unzip -q "$file" -d "$dir/extract"
  rm "$file"
}
archive arm https://download.agora.io/sdk/release/agora_rtc_sdk_aarch64-linux-gnu-v4.4.32.179_1292102_SERVER_20260911_105817-1292102.zip 4cd33569d6c9f3eedea2481a76e50794be8f97d34066f9727ba9e59f54bd0546
archive go https://proxy.golang.org/github.com/%21agora%21i%21o-%21extensions/%21agora-%21golang-%21server-%21s%21d%21k/v2/@v/v2.4.20.zip 1bc89a96b740b63f7ba234f3e488508755e97dbf152ca733e365fb772c385464
mv "$dir/extract/github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/v2@v2.4.20" "$dir/sdk"
mv "$dir/extract/agora_sdk" "$dir/sdk/"
cp -R native/rtc/inputs native/mac src package.json "$dir/"
cp native/rtc/recipe/{production-pins.mjs,publisher.go.mod} "$dir/"
cp native/rtc/witness-116/plan/{audio_continuity_test.go,neutral_test.go,fixture.sh} native/rtc/agora-comparison/{stats.go.txt,sdk_test.go} "$dir/"
docker build --platform linux/arm64 -t "${MAC_IMAGE:-bwp-mac:local}" -f "$dir/mac/Dockerfile" "$dir"
