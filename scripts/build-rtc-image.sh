#!/usr/bin/env bash
# Build and qualify one final App image on a disposable native x64 runner.
set +x
set -euo pipefail
umask 077
export LC_ALL=C DOCKER_BUILDKIT=1
unset DOCKER_CONTEXT DOCKER_HOST

release=${1:?exact source SHA required}
receipt=${2:?private receipt path required}
expected_manifest=${3-}
qualification=${4-}
[[ -z $qualification || $qualification == --check-decoded-rates ]] || exit 1
phase=placement
exec 3>&2
diagnostics=$(mktemp -d "${receipt%/*}/rtc-image-diagnostics.XXXXXXXX")
work=$(mktemp -d)
finish() {
  local rc=$?
  {
    if [[ -d $work/app/bundle && ! -L $work/app/bundle ]]; then chmod u+w "$work/app/bundle"; fi
    rm -rf -- "$work"
  } || { if (( rc == 0 )); then rc=1; phase=cleanup; fi; }
  if (( rc != 0 )); then printf 'rtc-image:%s failed (exit %s)\n' "$phase" "$rc" >&3; fi
  exit "$rc"
}
trap finish EXIT
exec >"$diagnostics/qualification.log" 2>&1
[[ $release =~ ^[0-9a-f]{40}$ && $(git rev-parse HEAD) == "$release" && ! -e $receipt ]] || exit 1
[[ -z $expected_manifest || $expected_manifest =~ ^[0-9a-f]{64}$ ]] || exit 1
[[ $(uname -sm) == 'Linux x86_64' ]] || exit 1
docker=(docker --host unix:///var/run/docker.sock)
[[ $("${docker[@]}" version --format '{{.Server.Os}}/{{.Server.Arch}}') == linux/amd64 ]] || exit 1

phase=source-archive
mkdir -p "$work/source" "$work/bootstrap" "$work/app"
git archive "$release" -- package.json package-lock.json src public web scripts/build-web.js native/opening/startup-profile.mjs \
  native/rtc/inputs native/rtc/recipe native/rtc/Dockerfile.app |
  tar --extract --no-same-owner --same-permissions --directory "$work/source"
rtc="$work/source/native/rtc"
recipe="$rtc/recipe"
input="$rtc/inputs"
for path in package.json package-lock.json src public web scripts/build-web.js native/opening; do
  mkdir -p "$work/app/$(dirname "$path")"
  cp -pR "$work/source/$path" "$work/app/$path"
done
chmod -R a+rX "$work/app"

phase=acquisition
while IFS=$'\t' read -r checksum filename url; do
  [[ $checksum =~ ^[0-9a-f]{64}$ && $filename =~ ^[a-z0-9.-]+$ && $url == https://* ]] || exit 1
  curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --max-time 180 --output "$work/bootstrap/$filename" "$url"
  printf '%s  %s\n' "$checksum" "$work/bootstrap/$filename" | sha256sum --strict -c -
done <"$recipe/TOOLCHAIN-INPUTS.tsv"
python3 "$recipe/acquire-agora.py" "$input/sdk"
chmod -R a+rX "$input" "$recipe"

phase=toolchain
builder_tag="bili-rtc-toolchain:${work##*.}"
"${docker[@]}" build --platform linux/amd64 --target toolchain --tag "$builder_tag" \
  -f "$recipe/Dockerfile.toolchain" "$work/bootstrap"
builder=$("${docker[@]}" image inspect --format '{{.Id}}' "$builder_tag")
[[ $builder =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
phase=runtime-build
isolation=(--rm --pull=never --platform linux/amd64 --network none --read-only --user 1000:1000
  --cap-drop ALL --security-opt no-new-privileges --no-healthcheck)
"${docker[@]}" run "${isolation[@]}" \
  --tmpfs /build:rw,exec,nosuid,nodev,size=2g,uid=1000,gid=1000,mode=0700 \
  --tmpfs /tmp:rw,exec,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0700 \
  --tmpfs /output:rw,exec,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0700 \
  --mount "type=bind,src=$input,dst=/input,readonly" --mount "type=bind,src=$recipe,dst=/recipe,readonly" \
  --entrypoint /bin/bash "$builder" -ec '
    /bin/bash /recipe/build-source-only.sh >&2
    tar -C /output -cf - bundle runtime.sha256
  ' |
  tar --extract --no-same-owner --same-permissions --directory "$work/app"
manifest=$(sha256sum "$work/app/bundle/runtime.json")
manifest=${manifest%% *}
[[ $manifest =~ ^[0-9a-f]{64}$ && $(<"$work/app/runtime.sha256") == "$manifest" ]] || exit 1
rm -- "$work/app/runtime.sha256"
if [[ -n $expected_manifest ]]; then
  phase=playback-manifest
  [[ $manifest == "$expected_manifest" ]] || exit 1
fi

phase=app-build
cp "$work/bootstrap/ca-certificates.deb" "$work/app/"
cat "$recipe/Dockerfile.toolchain" "$rtc/Dockerfile.app" >"$work/Dockerfile"
app_tag="bili-rtc-app:${work##*.}"
"${docker[@]}" build --platform linux/amd64 --target app --build-arg "RELEASE_SHA=$release" \
  --tag "$app_tag" -f "$work/Dockerfile" "$work/app"
image=$("${docker[@]}" image inspect --format '{{.Id}}' "$app_tag")
[[ $image =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
[[ $("${docker[@]}" image inspect --format '{{.Os}}/{{.Architecture}} {{.Config.User}}' "$image") == 'linux/amd64 1000:1000' ]] || exit 1

entrypoint=$(sha256sum "$work/app/src/server.js")
loader=$(sha256sum "$work/app/src/rtc-runtime.js")
probe() {
  local pin=$1
  shift
  "${docker[@]}" run "${isolation[@]}" --tmpfs /tmp:rw,exec,nosuid,nodev,size=192m,mode=1777 \
    --entrypoint /bin/sh "$image" -ec '
      test "$RELEASE_SHA" = "$1"
      test "$(id -u):$(id -g)" = 1000:1000
      printf "%s  /app/src/server.js\n%s  /app/src/rtc-runtime.js\n%s  /opt/bili-rtc/runtime.json\n" "$2" "$3" "$4" |
        sha256sum --strict -c -
      test -x /opt/bili-rtc/reader && test -x /opt/bili-rtc/publisher
      pin=$5
      shift 5
      exec env -i PATH=/usr/local/bin:/usr/bin:/bin BILI_RTC_RUNTIME=owned BILI_RTC_RUNTIME_SHA256="$pin" \
        AGORA_APP_ID=00000000000000000000000000000000 AGORA_APP_CERTIFICATE=00000000000000000000000000000000 \
        node /app/src/server.js --check-rtc-runtime "$@"
    ' sh "$release" "${entrypoint%% *}" "${loader%% *}" "$manifest" "$pin" "$@"
}

phase=app-positive
if [[ -n $expected_manifest ]]; then
  probe "$manifest" --require-playback-receipts
else
  probe "$manifest"
fi
phase=app-negative
wrong_exit=0
probe "$(printf '%064d' 0)" 2>"$diagnostics/wrong.stderr" || wrong_exit=$?
if [[ $wrong_exit != 1 ]] ||
   ! grep -Fq 'Owned RTC runtime is unavailable or does not match the approved bundle' "$diagnostics/wrong.stderr" ||
   ! grep -Fq 'at loadPackagedRtcRuntime' "$diagnostics/wrong.stderr"; then
  printf 'Wrong-digest control failed with exit %s.\n' "$wrong_exit" >&2
  exit 1
fi
if [[ $qualification == --check-decoded-rates ]]; then
  phase=decoded-rate-qualification
  git archive "$release" -- test/rtc-decoded-rates.mjs test/public-bv-fixtures.mjs test/progressive-tail-fixtures.mjs native/rtc/witness-116/plan/zz_amd64_witness.go \
    native/rtc/witness-116/plan/{neutral,audio_continuity}_test.go |
    tar --extract --no-same-owner --same-permissions --directory "$work/source"
  checks=()
  mounts=(--mount "type=bind,src=$work/source/test/rtc-decoded-rates.mjs,dst=/app/test/rtc-decoded-rates.mjs,readonly"
    --mount "type=bind,src=$work/source/test/progressive-tail-fixtures.mjs,dst=/app/test/progressive-tail-fixtures.mjs,readonly"
    --mount "type=bind,src=$work/source/test/public-bv-fixtures.mjs,dst=/app/test/public-bv-fixtures.mjs,readonly")
  if [[ -n $expected_manifest ]]; then
    phase=offline-witness-build
    # Keep the SDK connection witness outside the production build and image.
    # Reproduce the sealed bundle, then rebuild just the publisher with the
    # existing offline connection callbacks and the same toolchain and inputs.
    "${docker[@]}" run "${isolation[@]}" \
      --tmpfs /build:rw,exec,nosuid,nodev,size=2g,uid=1000,gid=1000,mode=0700 \
      --tmpfs /tmp:rw,exec,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0700 \
      --tmpfs /output:rw,exec,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0700 \
      --mount "type=bind,src=$input,dst=/input,readonly" --mount "type=bind,src=$recipe,dst=/recipe,readonly" \
      --mount "type=bind,src=$rtc/witness-116/plan/zz_amd64_witness.go,dst=/witness.go,readonly" \
      --mount "type=bind,src=$rtc/witness-116/plan/neutral_test.go,dst=/neutral_test.go,readonly" \
      --mount "type=bind,src=$rtc/witness-116/plan/audio_continuity_test.go,dst=/audio_continuity_test.go,readonly" \
      --entrypoint /bin/bash "$builder" -ec '
        source /recipe/build-source-only.sh >&2
        [[ $(cat /output/runtime.sha256) == "$1" ]]
        cp /neutral_test.go /audio_continuity_test.go .
        ln -s /output/bundle/reader /build/reader
        go_command test -c -o /build/audio-tests -trimpath -buildvcs=false -mod=mod -tags agora_native,raw_opening_trial,bili_decoded_production \
          .
        LD_LIBRARY_PATH=/input/sdk/agora_sdk /build/audio-tests -test.run "^Test(NeutralOpening$|AudioContinuity)" -test.count=1 -test.v >&2
        cp /witness.go zz_amd64_witness.go
        go_command build -trimpath -buildvcs=false -mod=mod -tags agora_native,raw_opening_trial,bili_decoded_production,bili_amd64_witness -o /build/witness .
        cat /build/witness
      ' bash "$manifest" >"$work/publisher-witness"
    phase=offline-witness-mode
    chmod 0555 "$work/publisher-witness"
    checks+=(--require-playback-receipts)
    mounts+=(--mount "type=bind,src=$work/publisher-witness,dst=/proof/publisher-witness,readonly"
      --mount "type=bind,src=$work/app/bundle/reader,dst=/proof/reader,readonly")
  fi
  phase=offline-source-and-controls
  "${docker[@]}" run --init "${isolation[@]}" --tmpfs /tmp:rw,exec,nosuid,nodev,size=192m,mode=1777 \
    "${mounts[@]}" --entrypoint /usr/bin/timeout "$image" --kill-after=3s 480s node /app/test/rtc-decoded-rates.mjs "${checks[@]}" >&3
fi
phase=receipt
jq -n --arg sourceSha "$release" --arg imageId "$image" --arg manifestSha256 "$manifest" \
  --arg expectedManifest "$expected_manifest" '
  {$sourceSha,$imageId,$manifestSha256,platform:"linux/amd64",uid:1000,positive:"accepted",wrongDigest:"refused"} +
  (if $expectedManifest == "" then {} else {playbackReceipts:true} end)
' >"$receipt"
