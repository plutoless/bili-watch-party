#!/usr/bin/env bash
# Prepare the private GHCR namespace with an inert marker if necessary.
set +x
set -euo pipefail
umask 077
export LC_ALL=C
unset DOCKER_CONTEXT DOCKER_HOST

repository=plutoless/bili-watch-party
image="ghcr.io/$repository"
: "${GH_TOKEN:?Actions package token required}"
[[ $GITHUB_EVENT_NAME == workflow_dispatch && $GITHUB_REPOSITORY == "$repository" &&
   $GITHUB_REF == refs/heads/main && $GITHUB_SHA =~ ^[0-9a-f]{40}$ &&
   $GITHUB_RUN_ID =~ ^[0-9]+$ && $GITHUB_RUN_ATTEMPT =~ ^[0-9]+$ ]] || exit 1
[[ $(git rev-parse HEAD) == "$GITHUB_SHA" ]] || exit 1
[[ $(git ls-remote --exit-code "https://github.com/$repository.git" refs/heads/main | cut -f1) == "$GITHUB_SHA" ]] || exit 1

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/docker"
docker=(docker --config "$work/docker" --host unix:///var/run/docker.sock)
request=(-q --silent --show-error --proto '=https' --max-time 30
  --output "$work/response.json" --write-out '%{http_code}')
pull_scope=(--get --data-urlencode 'service=ghcr.io'
  --data-urlencode "scope=repository:$repository:pull" https://ghcr.io/token)

registry_error() {
  jq -e --arg code "$1" '.errors | any(.code == $code)' "$work/response.json" >/dev/null
}

# Return 0 for a readable nonpublic package. Return 3 for a known access or
# absence response where only an inert marker may be tried. Anything else stops.
package_state() {
  local http registry_token
  http=$(curl "${request[@]}" https://api.github.com/users/plutoless) || return 1
  [[ $http == 200 ]] && jq -e '.login == "plutoless" and .type == "User"' "$work/response.json" >/dev/null || return 1

  http=$(curl "${request[@]}" "${pull_scope[@]}") || return 1
  [[ $http == 403 ]] && registry_error DENIED || return 1

  http=$(printf 'user = "%s:%s"\n' "$GITHUB_ACTOR" "$GH_TOKEN" |
    curl "${request[@]}" --config - "${pull_scope[@]}") || return 1
  if [[ $http == 403 ]] && registry_error DENIED; then return 3; fi
  [[ $http == 200 ]] || return 1
  registry_token=$(jq -er '.token | strings | select(length > 0)' "$work/response.json") || return 1

  http=$(printf 'header = "Authorization: Bearer %s"\n' "$registry_token" |
    curl "${request[@]}" --config - "https://ghcr.io/v2/$repository/tags/list?n=1") || return 1
  if [[ $http == 200 ]]; then
    jq -e --arg repository "$repository" '.name == $repository and (.tags | type == "array")' "$work/response.json" >/dev/null || return 1
    if jq -e '.tags | length > 0' "$work/response.json" >/dev/null; then return 0; fi
    return 3
  fi
  case $http in
    404) registry_error NAME_UNKNOWN && return 3 ;;
    401) registry_error UNAUTHORIZED && return 3 ;;
    403) registry_error DENIED && return 3 ;;
  esac
  return 1
}

package_exit=0
package_state 2>"$work/preflight.log" || package_exit=$?
case $package_exit in
  0) printf '%s\n' 'GHCR preparation: existing nonpublic package.'; exit 0 ;;
  3) ;;
  *) printf '%s\n' 'GHCR preparation refused: public or unverified package.' >&2; exit 1 ;;
esac

marker="$image:private-bootstrap-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
mkdir "$work/context"
printf '%s\n' 'Bili Watch Party GHCR namespace marker.' >"$work/context/marker"
printf '%s\n' 'FROM scratch' 'LABEL org.opencontainers.image.source="https://github.com/plutoless/bili-watch-party"' \
  'COPY marker /marker' >"$work/context/Dockerfile"

# Preserve only fixed status in workflow output. The marker is the sole possible write.
if ! {
  "${docker[@]}" build --platform linux/amd64 --network none --tag "$marker" "$work/context" &&
  marker_id=$("${docker[@]}" image inspect --format '{{.Id}}' "$marker") &&
  [[ $marker_id =~ ^sha256:[0-9a-f]{64}$ ]] &&
  printf '%s\n' "$GH_TOKEN" | "${docker[@]}" login ghcr.io --username "$GITHUB_ACTOR" --password-stdin &&
  "${docker[@]}" image push "$marker" &&
  package_state &&
  "${docker[@]}" manifest inspect "$marker" |
    jq -e --arg id "$marker_id" '.schemaVersion == 2 and .config.digest == $id and (.layers | length == 1)'
} >"$work/marker.log" 2>&1; then
  printf '%s\n' 'GHCR preparation failed at the inert marker or the nonpublic readback.' >&2
  exit 1
fi
printf '%s\n' 'GHCR preparation: inert marker verified in the nonpublic package.'
