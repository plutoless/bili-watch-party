#!/usr/bin/env bash
# The owner PAT is scoped to packages and lives only in the protected release job.
set +x
set -euo pipefail
umask 077
export LC_ALL=C
unset DOCKER_CONTEXT DOCKER_HOST

repository=plutoless/bili-watch-party
owner=plutoless
package=bili-watch-party
image="ghcr.io/$repository"
endpoint="https://api.github.com/user/packages/container/$package"
# Fifteen decimal digits remain exact even with jq's binary64 number backend.
package_id_pattern='[1-9][0-9]{0,14}'
expected=${1:?reviewed package ID or new required}
receipt=${2-}
expected_manifest=${3-}
[[ $expected == new || $expected =~ ^$package_id_pattern$ ]] || exit 1
[[ ${GHCR_PUBLISH_TOKEN:-} =~ ^ghp_[A-Za-z0-9]+$ && ${GHCR_REPO_TOKEN:-} =~ ^[A-Za-z0-9_.-]+$ ]] || {
  printf '%s\n' 'rtc-publish: protected package credentials unavailable' >&2
  exit 1
}
[[ $GITHUB_EVENT_NAME == workflow_dispatch && $GITHUB_REPOSITORY == "$repository" &&
   $GITHUB_ACTOR == "$owner" && $GITHUB_TRIGGERING_ACTOR == "$owner" &&
   $GITHUB_REF == refs/heads/main && $GITHUB_SHA =~ ^[0-9a-f]{40}$ &&
   $GITHUB_RUN_ID =~ ^[0-9]+$ && $GITHUB_RUN_ATTEMPT =~ ^[0-9]+$ ]] || exit 1

work=$(mktemp -d)
phase=package
exec 3>&1 4>&2
finish() {
  local rc=$?
  rm -rf -- "$work"
  if (( rc != 0 )); then printf 'rtc-publish:%s failed (exit %s)\n' "$phase" "$rc" >&4; fi
  exit "$rc"
}
trap finish EXIT
exec >"$work/publication.log" 2>&1
mkdir "$work/docker"
docker=(docker --config "$work/docker" --host unix:///var/run/docker.sock)
request=(-q --silent --show-error --proto '=https' --max-time 30
  --output "$work/response.json" --write-out '%{http_code}')
owner_api() {
  printf 'header = "Authorization: Bearer %s"\n' "$GHCR_PUBLISH_TOKEN" |
    curl "${request[@]}" --config - --dump-header "$work/headers" \
      --header 'Accept: application/vnd.github+json' --header 'X-GitHub-Api-Version: 2022-11-28' "$1"
}
main_current() {
  [[ $(git rev-parse HEAD) == "$GITHUB_SHA" ]] &&
    [[ $(git ls-remote --exit-code "https://github.com/$repository.git" refs/heads/main | cut -f1) == "$GITHUB_SHA" ]]
}
check_owner() {
  local status
  status=$(owner_api https://api.github.com/user) || return 1
  [[ $status == 200 ]] && jq -e --arg owner "$owner" '.login == $owner and .type == "User"' "$work/response.json" >/dev/null || return 1
  awk 'tolower($0) ~ /^x-oauth-scopes:/ {
    sub(/^[^:]*:/, "")
    if ($0 ~ /(^|,)[[:space:]]*write:packages[[:space:]]*(,|$)/) found = 1
  } END { exit !found }' "$work/headers"
}

# Accept only the same authenticated endpoint and filters on a linked page.
package_page_url() {
  local url=$1 page=$2 query
  [[ $url == 'https://api.github.com/user/packages?'* ]] || return 1
  query=$(printf '%s\n' "${url#*\?}" | tr '&' '\n' | LC_ALL=C sort) || return 1
  [[ $query == "$(printf 'package_type=container\npage=%s\nper_page=100' "$page")" ]]
}

package_page_links() {
  awk '
    tolower($0) ~ /^link:/ {
      sub(/^[^:]*:/, "")
      count = split($0, links, ",")
      for (i = 1; i <= count; i++) {
        if (links[i] !~ /^[[:space:]]*<https:\/\/[^<>[:space:]]+>[[:space:]]*;[[:space:]]*rel="(first|prev|next|last)"[[:space:]]*$/) exit 1
        split(links[i], fields, /[<>"]/)
        relation = fields[4]
        if (relation in urls) exit 1
        urls[relation] = fields[2]
      }
    }
    END {
      print ("next" in urls ? urls["next"] : "-"), ("last" in urls ? urls["last"] : "-")
    }
  ' "$work/headers"
}

# Confirm absence using the owner's complete list as well as the exact endpoint.
package_absent() {
  local page status url next_url last_url links
  status=$(owner_api "$endpoint") || return 1
  [[ $status == 404 ]] || return 1
  url='https://api.github.com/user/packages?package_type=container&per_page=100&page=1'
  for ((page=1; page<=100; page++)); do
    status=$(owner_api "$url") || return 1
    [[ $status == 200 ]] || return 1
    jq -e --arg package "$package" '
      type == "array" and all(.[]; (.name | type) == "string" and .name != $package)
    ' "$work/response.json" >/dev/null || return 1
    links=$(package_page_links) || return 1
    read -r next_url last_url <<<"$links" || return 1
    if [[ $next_url == - ]]; then
      [[ $last_url == - ]] || package_page_url "$last_url" "$page" || return 1
      return 0
    fi
    package_page_url "$next_url" "$((page+1))" || return 1
    url=$next_url
  done
  return 1
}

# The owner's package access review is bound to the dispatch's exact package ID.
# Check that the package is private and unlinked, and that the public repository's
# package-read job token cannot obtain pull access even though the owner can.
package_private() {
  local status
  status=$(owner_api "$endpoint") || return 1
  [[ $status == 200 ]] || return 1
  jq -ers --arg owner "$owner" --arg package "$package" --arg expected "$1" --arg idPattern "$package_id_pattern" '
    select(length == 1) | .[0] | select(type == "object") |
    select(.name == $package and .owner.login == $owner and .owner.type == "User" and
      .package_type == "container" and .visibility == "private" and .repository == null) |
    .id | tostring | select(test("\\A" + $idPattern + "\\z") and ($expected == "new" or . == $expected))
  ' "$work/response.json"
}
repo_pull_denied() {
  local status
  status=$(printf 'user = "%s:%s"\n' "$GITHUB_ACTOR" "$GHCR_REPO_TOKEN" |
    curl "${request[@]}" --config - --get --data-urlencode 'service=ghcr.io' \
      --data-urlencode "scope=repository:$repository:pull" https://ghcr.io/token) || return 1
  if [[ $status == 403 ]]; then
    jq -e '.errors | any(.code == "DENIED")' "$work/response.json" >/dev/null
    return
  fi
  [[ $status == 200 ]] || return 1
  local bearer
  bearer=$(jq -er '.token | strings' "$work/response.json") || return 1
  [[ $bearer =~ ^[A-Za-z0-9.+_~/-]+=*$ ]] || return 1
  status=$(printf 'header = "Authorization: Bearer %s"\n' "$bearer" |
    curl "${request[@]}" --config - "https://ghcr.io/v2/$repository/tags/list?n=1") || return 1
  case $status in
    401) jq -e '.errors | any(.code == "UNAUTHORIZED")' "$work/response.json" >/dev/null ;;
    403) jq -e '.errors | any(.code == "DENIED")' "$work/response.json" >/dev/null ;;
    *) return 1 ;;
  esac
}
check_destination() {
  if [[ $expected == new ]]; then
    package_absent
  else
    package_private "$expected" >/dev/null && repo_pull_denied
  fi
}

main_current && check_owner && check_destination || exit 1
if [[ -z $receipt ]]; then
  printf '%s\n' 'rtc-publish: package preflight passed' >&3
  exit 0
fi

phase=identity
if [[ $receipt == --app ]]; then
  # Ordinary publication uses the same owner, package visibility and digest readback gates.
  platform=$("${docker[@]}" version --format '{{.Server.Os}}/{{.Server.Arch}}')
  [[ $platform == linux/amd64 || $platform == linux/arm64 ]]
  "${docker[@]}" build --provenance=false --platform "$platform" --build-arg "RELEASE_SHA=$GITHUB_SHA" \
    --label org.bili-watch-party.release="$GITHUB_SHA" --iidfile "$work/app.id" .
  id=$(<"$work/app.id")
  [[ $id =~ ^sha256:[0-9a-f]{64}$ ]]
  app=$("${docker[@]}" run -d --pull=never --network none --env HOST_PASSWORD=ci-release-fixture-only "$id")
  "${docker[@]}" exec "$app" node -e '
    (async () => {
      for (let i = 0; i < 30; i++) {
        try { if ((await (await fetch("http://127.0.0.1:3000/api/release")).json()).sha === process.argv[1]) return } catch {}
        await new Promise(r => setTimeout(r, 500))
      }
      process.exitCode = 1
    })()' "$GITHUB_SHA"
  "${docker[@]}" rm -f "$app"
else
  platform=linux/amd64
  [[ $expected_manifest =~ ^[0-9a-f]{64}$ ]] || exit 1
  jq -e --arg sha "$GITHUB_SHA" --arg expectedManifest "$expected_manifest" '
    .sourceSha == $sha and .platform == "linux/amd64" and .uid == 1000 and
    .positive == "accepted" and .wrongDigest == "refused" and .playbackReceipts == true and
    .manifestSha256 == $expectedManifest and
    (.imageId | test("\\Asha256:[0-9a-f]{64}\\z")) and
    (.manifestSha256 | test("\\A[0-9a-f]{64}\\z"))
  ' "$receipt" >/dev/null
  id=$(jq -r .imageId "$receipt")
  manifest=$(jq -r .manifestSha256 "$receipt")
fi
ref="$image:sha-$GITHUB_SHA-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
[[ $("${docker[@]}" image inspect --format '{{.Os}}/{{.Architecture}} {{.Id}}' "$id") == "$platform $id" ]] || exit 1
"${docker[@]}" image inspect "$id" | jq -e '.[0].Config.Labels["org.opencontainers.image.source"] == null' >/dev/null
"${docker[@]}" image tag "$id" "$ref"
[[ $("${docker[@]}" image inspect --format '{{.Id}}' "$ref") == "$id" ]] || exit 1
printf '%s\n' "$GHCR_PUBLISH_TOKEN" | "${docker[@]}" login ghcr.io --username "$owner" --password-stdin

# A flattened export misses overwritten/deleted layer bytes. Measure each uncompressed
# archive layer on the runner, including files hidden by later layers.
measurement=$("${docker[@]}" image save --platform "$platform" "$id" | python3 scripts/image-layer-bytes.py)
read -r size config_id <<<"$measurement"
[[ $size =~ ^[1-9][0-9]{0,10}$ && $config_id =~ ^sha256:[0-9a-f]{64}$ ]]
push_args=()
if [[ $receipt == --app ]]; then
  push_args=(--platform "$platform")
else
  [[ $config_id == "$id" ]]  # The RTC build receipt binds the original OCI config.
fi
phase=push
main_current && check_destination || exit 1
push_output=$("${docker[@]}" image push "${push_args[@]}" "$ref")
digest=$(sed -nE 's/^.*: digest: (sha256:[0-9a-f]{64}) size: [0-9]+$/\1/p' <<<"$push_output")
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1

phase=readback
package_id=$(package_private "$expected") && repo_pull_denied || exit 1
compressed=$("${docker[@]}" manifest inspect "$image@$digest" | jq -er --arg id "$config_id" '
  select(.schemaVersion == 2 and .config.digest == $id and (.layers | length > 0) and
    all(.layers[].size; type == "number" and . > 0 and . == floor)) | [.layers[].size] | add')
[[ $compressed =~ ^[1-9][0-9]{0,10}$ ]]
if [[ $receipt == --app ]]; then
  jq -cn --arg sourceSha "$GITHUB_SHA" --arg imageId "$config_id" --arg imageRef "$image@$digest" \
    --arg platform "$platform" --argjson unpackedBytes "$size" --argjson compressedBytes "$compressed" \
    '{$sourceSha,$imageId,$imageRef,$platform,$unpackedBytes,$compressedBytes}' | tee -a "$GITHUB_STEP_SUMMARY" >&3
  exit 0
fi
result=$(jq -cn --arg sourceSha "$GITHUB_SHA" --arg imageId "$id" --arg manifestSha256 "$manifest" \
  --arg imageRef "$image@$digest" --arg packageId "$package_id" --argjson unpackedBytes "$size" \
  --argjson compressedBytes "$compressed" '{$sourceSha,$imageId,$manifestSha256,$imageRef,$packageId,$unpackedBytes,$compressedBytes}')
printf '%s\n' "$result" >"${RUNNER_TEMP:?}/rtc-publication.json"
printf 'rtc-image-published-v1 %s\n' "$result" | tee -a "${GITHUB_STEP_SUMMARY:?}" >&3
