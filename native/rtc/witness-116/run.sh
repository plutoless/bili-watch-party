#!/usr/bin/env bash
# Run once on an approved native x64 host after pulling the private digest into its local Docker engine.
set +x
set -euo pipefail
umask 077
export LC_ALL=C DOCKER_BUILDKIT=1
unset DOCKER_CONTEXT DOCKER_HOST
packet=$(cd -- "$(dirname -- "$0")" && pwd -P)
source=6c387c2855f50483eaaf50c40ca83e410c519d16
ref=ghcr.io/plutoless/bili-watch-party@sha256:f51b6d7ba8cefd19d43b912a8d651d908a2363932562d5d3e30d5e956e57c19d
image=sha256:2bc41a00a16006d1cfe5840b300099770e860d9f792736affc94116e3302057b
manifest=97bb51f83e7ae520f3868075a474f5325480eecdbd23fe3a10cdae73fc0c3c3b
repo=$(cd -- "${1:?checkout path required}" && pwd -P)
mkdir -- "${2:?fresh private receipt directory required}"
receipt=$(cd -- "$2" && pwd -P)
exec 3>&1
exec >"$receipt/host.log" 2>&1
phase=placement
id=''
proof=''
removed=false
witness_exit=''
container_state=absent
source "$packet/container-custody.sh"
finish() {
  local rc=$?
  if (( rc != 0 )); then
    trap '' HUP INT TERM
    settle_failed_witness
    if [[ $phase == cleanup ]]; then
      jq -c --arg id "$id" --arg state "$container_state" --argjson exit "$rc" '
        . + {cleanup:{status:"failed",code:"cleanup-failed",$exit,container:{$id,$state}}}
      ' "$receipt/result.json" >&3
      return
    fi
    local trace='' trace_file=/dev/null
    if [[ -s $receipt/witness.jsonl ]]; then
      trace_file="$receipt/witness.jsonl"
      trace=$(sha256sum "$trace_file") || trace=''
      trace=${trace%% *}
      [[ $trace =~ ^[0-9a-f]{64}$ ]] || trace=''
    fi
    [[ $proof =~ ^[0-9a-f]{64}$ ]] || proof=''
    jq -cRn --arg phase "$phase" --arg trace "$trace" --arg witnessExit "$witness_exit" \
      --arg proof "$proof" --argjson exit "$rc" --arg id "$id" --arg containerState "$container_state" \
      -f "$packet/failure-summary.jq" "$trace_file" >&3
  fi
}
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
[[ $(uname -sm) == 'Linux x86_64' ]] || exit 1
docker=(docker --host unix:///var/run/docker.sock)
[[ $("${docker[@]}" version --format '{{.Server.Os}}/{{.Server.Arch}}') == linux/amd64 ]] || exit 1
engine=$("${docker[@]}" info --format '{{.ID}}')
[[ -n $engine ]] || exit 1
same_engine() { [[ $(timeout --kill-after=2s 8s "${docker[@]}" info --format '{{.ID}}') == "$engine" ]]; }
[[ $("${docker[@]}" image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}} {{.Config.User}}' "$ref") == "$image linux/amd64 1000:1000" ]]
[[ $("${docker[@]}" image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image") == "$source" ]]
phase=source
work="$receipt/build"
mkdir -p "$work"/{source,bootstrap,published,proof}
git -C "$repo" archive "$source" -- native/rtc/inputs native/rtc/recipe | tar -xf - -C "$work/source"
input="$work/source/native/rtc/inputs"
recipe="$work/source/native/rtc/recipe"
plan="$packet/plan"
expected_plan=$(awk '{print $2}' "$packet/PLAN-SHA256SUMS" | LC_ALL=C sort)
[[ $(cd "$packet" && find plan -type f -print | LC_ALL=C sort) == "$expected_plan" ]]
[[ -z $(find "$plan" ! -type f ! -type d -print -quit) ]]
(cd "$packet" && sha256sum --strict -c PLAN-SHA256SUMS)
[[ $(sha256sum "$plan/runtime.json" | cut -d' ' -f1) == "$manifest" ]]
# Public acquisitions reproduce the release recipe. The private image supplies this run's actual linked libraries.
phase=acquisition
while IFS=$'\t' read -r checksum filename url; do
  [[ $checksum =~ ^[0-9a-f]{64}$ && $filename =~ ^[a-z0-9.-]+$ && $url == https://* ]]
  curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --max-time 180 --output "$work/bootstrap/$filename" "$url"
  printf '%s  %s\n' "$checksum" "$work/bootstrap/$filename" | sha256sum --strict -c -
done <"$recipe/TOOLCHAIN-INPUTS.tsv"
python3 "$recipe/acquire-agora.py" "$input/sdk"
chmod -R a+rX "$input" "$recipe" "$work/published" "$work/proof"
phase=toolchain
same_engine
builder_tag="bili-rtc-witness:$(basename "$(mktemp -d "$work/toolchain.XXXXXXXX")")"
"${docker[@]}" build --platform linux/amd64 --target toolchain --quiet \
  --tag "$builder_tag" -f "$recipe/Dockerfile.toolchain" "$work/bootstrap" >"$receipt/toolchain.id"
builder=$(<"$receipt/toolchain.id")
[[ $builder =~ ^sha256:[0-9a-f]{64}$ ]]
[[ $("${docker[@]}" image inspect --format '{{.Os}}/{{.Architecture}}' "$builder") == linux/amd64 ]]
isolation=(--pull=never --platform linux/amd64 --network none --read-only --user 1000:1000
  --cap-drop ALL --security-opt no-new-privileges --no-healthcheck --pids-limit 256)
phase=published-members
same_engine
members=(runtime.json raw-profile.json libagora_rtc_sdk.so libagora-fdkaac.so libagora-ffmpeg.so libagora-soundtouch.so libaosl.so)
"${docker[@]}" run --rm "${isolation[@]}" --entrypoint /bin/tar "$image" \
  -C /opt/bili-rtc -cf - "${members[@]}" | tar --no-same-owner -xf - -C "$work/published" -- "${members[@]}"
cmp -- "$plan/runtime.json" "$work/published/runtime.json"
chmod -R a+rX "$work/published"
phase=proof-build
same_engine
"${docker[@]}" run --rm "${isolation[@]}" \
  --tmpfs /build:rw,exec,nosuid,nodev,size=2g,uid=1000,gid=1000,mode=0700 \
  --tmpfs /tmp:rw,exec,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0700 \
  --mount "type=bind,src=$input,dst=/input,readonly" --mount "type=bind,src=$recipe,dst=/recipe,readonly" \
  --mount "type=bind,src=$plan,dst=/plan,readonly" --mount "type=bind,src=$work/published,dst=/published,readonly" \
  --entrypoint /bin/bash "$builder" /plan/compile.sh >"$work/proof/publisher-witness"
proof=$(sha256sum "$work/proof/publisher-witness" | cut -d' ' -f1)
[[ $proof =~ ^[0-9a-f]{64}$ && $proof != "$(jq -r .files.publisher "$plan/runtime.json")" ]]
printf '%s\n' "$proof" >"$receipt/proof-publisher.sha256"
chmod 0555 "$work/proof/publisher-witness"
phase=witness-placement
same_engine
id=$("${docker[@]}" create "${isolation[@]}" --restart no --cidfile "$receipt/container.id" \
  --tmpfs /scratch:rw,noexec,nosuid,nodev,size=192m,uid=1000,gid=1000,mode=0700 \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m,uid=1000,gid=1000,mode=0700 \
  --mount "type=bind,src=$plan,dst=/plan,readonly" \
  --mount "type=bind,src=$work/proof,dst=/proof,readonly" \
  --entrypoint /usr/bin/timeout "$image" --signal=TERM --kill-after=3s 35s /bin/bash /plan/guest.sh "$proof")
[[ $id =~ ^[0-9a-f]{64}$ && $(<"$receipt/container.id") == "$id" ]]
"${docker[@]}" inspect "$id" >"$receipt/before.json"
jq -e --arg id "$id" --arg image "$image" --arg plan "$plan" --arg proof "$work/proof" '
  length == 1 and (.[0] | .Id == $id and .Image == $image and .State.Status == "created" and
  .HostConfig.NetworkMode == "none" and .HostConfig.RestartPolicy.Name == "no" and
  .HostConfig.ReadonlyRootfs and (.HostConfig.Privileged | not) and
  .Config.User == "1000:1000" and ([.Mounts[] | select(.Type == "bind")] | length) == 2 and
  any(.Mounts[]; .Type == "bind" and .Source == $plan and .Destination == "/plan" and .RW == false) and
  any(.Mounts[]; .Type == "bind" and .Source == $proof and .Destination == "/proof" and .RW == false))
' "$receipt/before.json"
same_engine
phase=first-witness
witness_exit=0
timeout --kill-after=4s 40s "${docker[@]}" start -a "$id" >"$receipt/witness.jsonl" 2>"$receipt/witness.stderr" || witness_exit=$?
printf '%s\n' "$witness_exit" >"$receipt/witness.exit"
[[ $witness_exit == 0 ]]
[[ $(witness_state "$receipt/after.json") == exited ]]
jq -e '.[0].State | .Status == "exited" and .ExitCode == 0 and (.OOMKilled | not)' "$receipt/after.json"
phase=receipt
trace=$(sha256sum "$receipt/witness.jsonl" | cut -d' ' -f1)
jq -es --arg source "$source" --arg ref "$ref" --arg image "$image" --arg manifest "$manifest" \
  --arg proof "$proof" --arg trace "$trace" '
  [.[] | select(.kind == "component-result")] as $rows |
  select(($rows | length) == 1 and (any(.[]; .kind == "first-failure") | not)) |
  $rows[0] |
  select(.result == "pass" and .forwardBypassProved == true and .skipped > 0 and .finish.cursorId == 4 and .retired.id == 5) |
  {result, sourceSha:$source, image:$ref, imageId:$image, manifestSha256:$manifest, proofPublisherSha256:$proof,
    witnessTraceSha256:$trace, platform:"linux/amd64", uid:1000, videoCount, audioCount, predecessorCount,
    replaced, skipped, replacementDispositions, predecessorRetainedOrdinal:.predecessor.retainedOrdinal,
    seekPts:1200000, seekSample:57600, finishPts:.finish.pts, finishAudioSamples:.finish.audioSamples,
    finishPcmRemainderSamples:.finish.pcmRemainder.samples, retiredTeardowns:.retired.teardowns}
' "$receipt/witness.jsonl" >"$receipt/result.json"
phase=cleanup
same_engine
[[ $("${docker[@]}" image inspect --format '{{.Id}}' "$builder_tag") == "$builder" ]]
"${docker[@]}" image rm "$builder_tag" >/dev/null
same_engine
"${docker[@]}" rm "$id" >/dev/null
removed=true
rm -rf -- "$work"
cat "$receipt/result.json" >&3
