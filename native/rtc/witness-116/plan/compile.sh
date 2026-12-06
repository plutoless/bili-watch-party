#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $(uname -sm) == 'Linux x86_64' && $(id -u):$(id -g) == 1000:1000 ]]
[[ $(go version) == 'go version go1.27.4 linux/amd64' && $(zig version) == 0.15.2 ]]
cd /input
[[ -z $(find . ! -type f ! -type d -print -quit) ]]
diff -u <(cut -c67- /recipe/{BILI-SOURCE-ONLY,AGORA-INPUT}-SHA256SUMS | LC_ALL=C sort) \
  <(find . -type f -printf '%P\n' | LC_ALL=C sort)
sha256sum --strict -c /recipe/BILI-SOURCE-ONLY-SHA256SUMS >&2
sha256sum --strict -c /recipe/AGORA-INPUT-SHA256SUMS >&2
for lib in libagora_rtc_sdk.so libagora-fdkaac.so libagora-ffmpeg.so libagora-soundtouch.so libaosl.so; do
  cmp -- "/input/sdk/agora_sdk/$lib" "/published/$lib"
done
node -e '
  const {readFileSync} = require("node:fs");
  const {createHash} = require("node:crypto");
  const hash = data => createHash("sha256").update(data).digest("hex");
  const manifest = readFileSync("/plan/runtime.json");
  if (hash(manifest) !== "97bb51f83e7ae520f3868075a474f5325480eecdbd23fe3a10cdae73fc0c3c3b") process.exit(1);
  for (const [name, expected] of Object.entries(JSON.parse(manifest).files)) {
    if ((name.endsWith(".so") || name === "raw-profile.json") &&
        hash(readFileSync("/published/" + name)) !== expected) process.exit(1);
  }
'
work=/build/work
mkdir -p "$work"/{go-cache,mod,gopath,tmp,zig-local,zig-global}
cp -R /input/publisher "$work/publisher"
chmod -R u+w "$work/publisher"
cd "$work/publisher"
cp /recipe/publisher.go.mod go.mod
cp /published/raw-profile.json raw-profile.json
cp /plan/zz_amd64_witness.go .
git apply --unidiff-zero --check /plan/cutover.patch
git apply --unidiff-zero /plan/cutover.patch
env -i PATH="$PATH" GOOS=linux GOARCH=amd64 GOAMD64=v1 CGO_ENABLED=1 GOTOOLCHAIN=local GOENV=off \
  GOPROXY=off GOSUMDB=off GOWORK=off GOCACHE="$work/go-cache" GOMODCACHE="$work/mod" \
  GOPATH="$work/gopath" TMPDIR="$work/tmp" ZIG_LOCAL_CACHE_DIR="$work/zig-local" \
  ZIG_GLOBAL_CACHE_DIR="$work/zig-global" CC="$(command -v zig) cc -target x86_64-linux-gnu.2.31" \
  go build -trimpath -buildvcs=false -mod=mod -tags agora_native,raw_opening_trial,bili_decoded_production,bili_amd64_witness \
    -o /build/publisher-witness .
readelf -h -l -d /build/publisher-witness >&2
readelf -h /build/publisher-witness | grep -q 'Machine:.*X86-64'
readelf -d /build/publisher-witness | grep -q 'NEEDED.*\[libagora_rtc_sdk.so\]'
go version -m /build/publisher-witness >&2
cat /build/publisher-witness
