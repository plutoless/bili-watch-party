#!/usr/bin/env bash
# Invoked over pinned SSH with the source-only tar on stdin.
set +x
set -Eeuo pipefail
umask 077
export LC_ALL=C
exec 3>&1 >/dev/null 2>&1
phase=40
trap 'exit "$phase"' ERR

release=$1 archive=$2 entrypoint=$3 loader=$4 dockerfile=$5
[[ $release =~ ^[0-9a-f]{40}$ && $archive =~ ^[0-9a-f]{64}$ &&
   $entrypoint =~ ^[0-9a-f]{64}$ && $loader =~ ^[0-9a-f]{64}$ && $dockerfile =~ ^[0-9a-f]{64}$ ]]
config="$HOME/.config/bili-watch-party"
root="$HOME/.local/share/bili-watch-party-deploy"
# Bind the pinned SSH target's existing local Docker socket to the independently
# observed healthy RTC-off deployment. No ambient Docker context supplies this endpoint.
endpoint=unix:///var/run/docker.sock
live_image=sha256:2fcc3accde8f94dc831360711211bee2f9e711adc352a99dbd5f1c25e4cbe51c
live_release=2aaa2d844a6ea3dd9ef0b74e088acf85c7c2dedc
[[ $(uname -sm) == 'Linux x86_64' && -S ${endpoint#unix://} ]]

phase=41
[[ $root =~ ^/[A-Za-z0-9._/-]+$ && $(realpath -- "$root") == "$root" &&
   -d $root && ! -L $root && -O $root && $(stat -c %a "$root") == 700 &&
   -f $root/deploy.lock && ! -L $root/deploy.lock && -O $root/deploy.lock ]]
exec 9<"$root/deploy.lock"
flock -xn 9
[[ -d $config && ! -L $config && -O $config && $(stat -c %a "$config") == 700 &&
   -f $config/compose-project && ! -L $config/compose-project ]]
(( $(stat -c %s "$config/compose-project") <= 128 ))
project=$(<"$config/compose-project")
[[ $project =~ ^[a-z0-9][a-z0-9_-]*$ ]]

phase=40
docker_bin=$(type -P docker)
[[ $docker_bin == /* ]]
docker_config=$(mktemp -d "$root/rtc-docker.XXXXXXXX")
trap 'rm -rf -- "$docker_config"' EXIT
docker_client() {
  # An empty client config and no credential helpers on PATH keep pulls anonymous.
  env -i HOME="$docker_config" PATH=/dev/null LC_ALL=C \
    "$docker_bin" --config "$docker_config" --host "$endpoint" "$@"
}
daemon=$(docker_client info --format '{{.ID}}')
[[ $daemon =~ ^[A-Za-z0-9:._-]{1,128}$ ]]
approved_docker() {
  [[ $(docker_client info --format '{{.ID}}') == "$daemon" ]] || return 1
  docker_client "$@"
}
[[ $(approved_docker version --format '{{.Server.Os}}/{{.Server.Arch}}') == linux/amd64 ]] || exit "$phase"

phase=41
select_live_app() {
  approved_docker ps -q --no-trunc --filter "label=com.docker.compose.project=$project" \
    --filter label=com.docker.compose.service=app --filter label=com.docker.compose.config-hash \
    --filter label=com.docker.compose.oneoff=False
}
live_snapshot() {
  local app selected observed identity started marker
  local format='{{.Image}} {{.State.Status}} {{.State.Health.Status}} {{.State.StartedAt}}{{range .Config.Env}}{{if eq (index (split . "=") 0) "BILI_RTC_RUNTIME"}} RTC{{end}}{{end}}'
  app=$(select_live_app) && [[ $app =~ ^[0-9a-f]{64}$ ]] || return 1
  identity=$(approved_docker container inspect --format "$format" "$app") || return 1
  started='[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z'
  [[ $identity =~ ^$live_image\ running\ healthy\ $started$ && $identity != *' 0001-'* ]] || return 1
  marker=$(approved_docker exec "$app" /usr/bin/printenv RELEASE_SHA) && [[ $marker == "$live_release" ]] || return 1
  selected=$(select_live_app) && [[ $selected == "$app" ]] || return 1
  observed=$(approved_docker container inspect --format "$format" "$selected") &&
    [[ $observed == "$identity" ]] || return 1
  printf '%s %s\n' "$app" "$identity"
}
live_identity=$(live_snapshot) || exit "$phase"

phase=48
# The base release does not require these host-side acquisition tools.
env -i PATH=/usr/bin:/bin curl --version | grep -E '^Protocols:.*[[:space:]]https([[:space:]]|$)'
env -i PATH=/usr/bin:/bin python3 -c 'import hashlib, sys, tempfile, zipfile; assert sys.version_info >= (3, 9)'

phase=42
job=$(mktemp -d "$root/rtc-qualification.XXXXXXXX")
# Keep the existing deployment directory and any prior qualified package intact.
trap 'rm -rf -- "$docker_config" "$job/source" "$job/rtc" "$job/bootstrap" "$job/source.tar" "$job/output.tar"' EXIT
exec >>"$job/qualification.log" 2>&1
head -c 1048577 >"$job/source.tar"
(( $(stat -c %s "$job/source.tar") <= 1048576 ))
printf '%s  %s\n' "$archive" "$job/source.tar" | sha256sum --strict -c -
mkdir "$job/source"
# Match release.sh's mode-preserving extract so the App UID can read /app.
tar -xf "$job/source.tar" --no-same-owner --same-permissions -C "$job/source"
[[ -z $(find "$job/source" ! -type f ! -type d -print -quit) ]]
mv -- "$job/source/native/rtc" "$job/rtc"
input="$job/rtc/inputs" recipe="$job/rtc/recipe"
[[ $(find "$job/rtc" -type f | wc -l) -eq 45 && $(find "$recipe" -type f | wc -l) -eq 8 ]]
(cd "$recipe"; sha256sum --strict -c - <<'SHA256'
6e85df3fbdfef4dd81cf34a296675056175dcebafd794c392bfd365e91978e5b  AGORA-INPUT-SHA256SUMS
24ec3049c3f21abe8074b2d5dfdbb3e17a38795046ffb01c99dd889dd84e1776  BILI-SOURCE-ONLY-SHA256SUMS
aeb10a4a659f8b96a15e08132707525379a613c11793fd8acf6202b571667f52  acquire-agora.py
54c7b7539533a58b2e47519c2eef2f38777964f4d4a3a984908829b6926b58f0  build-source-only.sh
ae9510ed1113d326b0281820c96918de626718506eae884fea055427f78c76df  production-pins.mjs
5c8525139a8c1bc316b078eeef6d648bcaf072fea55a687962c7f8aee47e58ea  publisher.go.mod
a11f63b6f2f24ee3252b5ea400c466fc842caff5062a98145bd857c07a9f3c59  Dockerfile.toolchain
1bdf567cf211694171aceb527759fabf1848b70f4f28acdac118619b7215c346  TOOLCHAIN-INPUTS.tsv
SHA256
)
(cd "$input"; [[ $(find . -type f | wc -l) -eq 37 ]]; sha256sum --strict -c "$recipe/BILI-SOURCE-ONLY-SHA256SUMS")
(cd "$job/source";
  printf '%s  Dockerfile\n%s  src/server.js\n%s  src/rtc-runtime.js\n' "$dockerfile" "$entrypoint" "$loader" | sha256sum --strict -c -
)

phase=49
app_tag="bili-rtc-qualification:$release-${job##*.}"
approved_docker build --platform linux/amd64 --build-arg "RELEASE_SHA=$release" \
  --tag "$app_tag" --iidfile "$job/app.iid" -f "$job/source/Dockerfile" "$job/source"
app_image=$(<"$job/app.iid")
[[ $app_image =~ ^sha256:[0-9a-f]{64}$ &&
   $(approved_docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Id}}' "$app_tag") == "linux/amd64 $app_image" ]]

phase=43
mkdir "$job/bootstrap"
while IFS=$'\t' read -r checksum filename url; do
  env -i PATH=/usr/bin:/bin curl -q --fail --silent --show-error --location \
    --proto '=https' --proto-redir '=https' --max-time 180 --output "$job/bootstrap/$filename" "$url"
  printf '%s  %s\n' "$checksum" "$job/bootstrap/$filename" | sha256sum --strict -c -
done <"$recipe/TOOLCHAIN-INPUTS.tsv"
env -i PATH=/usr/bin:/bin LC_ALL=C python3 "$recipe/acquire-agora.py" "$input/sdk"
# The job parent remains private. Docker mounts the guest-readable subtrees directly.
chmod -R a+rX "$input" "$recipe"

phase=44
approved_docker build --platform linux/amd64 --target toolchain -f "$recipe/Dockerfile.toolchain" \
  --iidfile "$job/builder.iid" "$job/bootstrap"
builder=$(<"$job/builder.iid")
[[ $builder =~ ^sha256:[0-9a-f]{64}$ &&
   $(approved_docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Id}}' "$builder") == "linux/amd64 $builder" ]]
# Use job-only tmpfs for /output, then stream only the sealed outputs into private custody.
isolation=(--rm --pull=never --platform linux/amd64 --network none --read-only --user 1000:1000
  --cap-drop ALL --security-opt no-new-privileges)
approved_docker run "${isolation[@]}" \
  --tmpfs /build:rw,exec,nosuid,nodev,size=2g,uid=1000,gid=1000,mode=0700 \
  --tmpfs /tmp:rw,exec,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0700 \
  --tmpfs /output:rw,exec,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0700 \
  --mount "type=bind,src=$input,dst=/input,readonly" --mount "type=bind,src=$recipe,dst=/recipe,readonly" \
  --entrypoint /bin/bash "$builder" -ec '
    /bin/bash /recipe/build-source-only.sh >&2
    tar -C /output -cf - bundle runtime.sha256
  ' >"$job/output.tar"
tar -xf "$job/output.tar" --no-same-owner --same-permissions -C "$job"
bundle=$(realpath -- "$job/bundle")
[[ $bundle == "$job/bundle" && -d $bundle && ! -L $bundle && $(stat -c %a "$bundle") == 555 ]]
manifest=$(sha256sum "$bundle/runtime.json")
manifest=${manifest%% *}
[[ $(cat "$job/runtime.sha256") == "$manifest" && $(stat -c %s "$job/runtime.sha256") -eq 65 &&
   $(stat -c %s "$bundle/runtime.json") -le 16384 ]]
(cd "$bundle";
  [[ $(find . -mindepth 1 -maxdepth 1 | wc -l) -eq 11 && $(find . -maxdepth 1 -type f | wc -l) -eq 11 ]]
  [[ -z $(find . -maxdepth 1 -type f ! -name reader ! -name publisher ! -perm 0444 -print -quit) ]]
  [[ $(stat -c %a reader) == 555 && $(stat -c %a publisher) == 555 ]]
  jq -er '
    select(.version == 1 and .target == {platform:"linux",arch:"x64",abi:"bookworm-x64-node24.23.0-137-napi10-glibc2.36-libav59"}) |
    .files | select(keys == ["clock-binding.node","libagora-fdkaac.so","libagora-ffmpeg.so","libagora-soundtouch.so",
      "libagora_rtc_sdk.so","libaosl.so","profile.mjs","publisher","raw-profile.json","reader"]) |
    to_entries[] | select(.value | test("\\A[0-9a-f]{64}\\z")) | "\(.value)  \(.key)"
  ' runtime.json >"$job/member-digests"
  [[ $(wc -l <"$job/member-digests") -eq 10 ]]
  sha256sum --strict -c "$job/member-digests"
)

app_probe() {
  approved_docker run "${isolation[@]}" --tmpfs /tmp:rw,exec,nosuid,nodev,size=192m,mode=1777 \
    --mount "type=bind,src=$bundle,dst=/opt/bili-rtc,readonly" --entrypoint /bin/sh "$app_image" -ec '
      test "$RELEASE_SHA" = "$1"
      printf "%s  /app/src/server.js\n%s  /app/src/rtc-runtime.js\n" "$2" "$3" | sha256sum -c - >&2
      exec env -i PATH=/usr/local/bin:/usr/bin:/bin BILI_RTC_RUNTIME=owned BILI_RTC_RUNTIME_SHA256="$4" \
        AGORA_APP_ID=00000000000000000000000000000000 AGORA_APP_CERTIFICATE=00000000000000000000000000000000 \
        node /app/src/server.js --check-rtc-runtime
    ' sh "$release" "$entrypoint" "$loader" "$1"
}
phase=45
app_probe "$manifest"
phase=46
wrong_status=0
app_probe "$(printf '%064d' 0)" 2>"$job/wrong-digest.stderr" || wrong_status=$?
[[ $wrong_status -eq 1 ]]
grep -Fq 'Owned RTC runtime is unavailable or does not match the approved bundle' "$job/wrong-digest.stderr"
grep -Fq 'at loadPackagedRtcRuntime' "$job/wrong-digest.stderr"

phase=41
[[ $(live_snapshot) == "$live_identity" ]] || exit "$phase"
phase=47
jq -n --arg release "$release" --arg sourceArchiveSha256 "$archive" \
  --arg builderImage "$builder" --arg appImage "$app_image" --arg bundleDir "$bundle" --arg manifestSha256 "$manifest" \
  --arg dockerEndpoint "$endpoint" --arg dockerDaemonId "$daemon" \
  --arg entrypointSha256 "$entrypoint" --arg loaderSha256 "$loader" --arg dockerfileSha256 "$dockerfile" \
  --arg appTag "$app_tag" --arg liveAppImage "$live_image" --arg liveRelease "$live_release" \
  '{$release,$sourceArchiveSha256,$builderImage,$appImage,$bundleDir,$manifestSha256,$entrypointSha256,$loaderSha256,$dockerfileSha256,
    $appTag,$liveAppImage,$liveRelease,$dockerEndpoint,$dockerDaemonId,
    positive:"accepted",wrongDigest:"refused"}' >"$job/qualified.json"
printf 'rtc-qualified-v1 %s\n' "$manifest" >&3
