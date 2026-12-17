#!/usr/bin/env bash
set -euo pipefail
umask 077

# Runs against a local Linux Docker Engine with loopback port 18443 free.
[[ $(uname -s) == Linux ]] || { echo 'Compose fixture requires Linux.'; exit 1; }
fixture=$(mktemp -d)
project=watch-release-${fixture##*.}
project=${project,,}
api=https://localhost:18443
web=https://watch.example.org
server_config="$fixture/home/.config/bili-watch-party"
mkdir -p "$server_config" "$fixture/first" "$fixture/upgrade"
printf '%s\n' "$project" >"$server_config/compose-project"
printf '%s\n' "PUBLIC_ORIGIN=$api" "WEB_ORIGIN=$web" 'HOST_PASSWORD=synthetic-test-password' \
  'WATCH_BIND_IP=127.0.0.1' 'WATCH_HTTPS_PORT=18443' \
  "WATCH_DATA_VOLUME=$project-rooms" "WATCH_TLS_VOLUME=$project-tls" >"$server_config/compose.env"

first=1111111111111111111111111111111111111111
second=2222222222222222222222222222222222222222
third=3333333333333333333333333333333333333333
for directory in "$fixture/first" "$fixture/upgrade"; do
  cp -pR Dockerfile .dockerignore compose.yaml compose.release.yaml package.json package-lock.json src public native web "$directory"
  mkdir -p "$directory/scripts"
  cp scripts/build-web.js "$directory/scripts/"
  # HTTPS on the fixture port is sufficient. Leave the runner's HTTP port available.
  sed -i '/WATCH_BIND_IP.*:80:80/d' "$directory/compose.yaml"
  printf '%s\n' '{' 'admin off' 'skip_install_trust' 'auto_https disable_redirects' '}' \
    '{$PUBLIC_ORIGIN} {' 'tls internal' 'reverse_proxy 127.0.0.1:3000' '}' >"$directory/Caddyfile"
done

compose() {
  COMPOSE_PROJECT_NAME=$project RELEASE_SHA=$1 docker compose --project-name "$project" \
    --env-file "$server_config/compose.env" -f "$2/compose.yaml" -f "$2/compose.release.yaml" "${@:3}"
}

source scripts/release-compose.sh

cleanup() {
  compose "$first" "$fixture/first" down --volumes >/dev/null 2>&1 || true
  docker image rm "$project-app:$first" "$project-app:$second" "$project-app:$third" >/dev/null 2>&1 || true
  docker rm -f -v "$project-registry" >/dev/null 2>&1 || true
  rm -rf "$fixture"
}
trap cleanup EXIT

# Exercise the production frontend COPY set without building the native RTC toolchain.
{ echo 'FROM node:24-bookworm-slim AS runtime'; cat native/rtc/Dockerfile.app; } |
  docker build --target frontend -f - "$fixture/first"

export FIXTURE_DOCKER_ERROR="$fixture/docker-error"
docker() {
  command docker "$@" 2>"$FIXTURE_DOCKER_ERROR"
}
export -f docker

# Publish on the fixture runner, then exercise digest placement and the same Compose activation.
docker run -d --name "$project-registry" -p 127.0.0.1::5000 registry:2 >/dev/null
registry=$(docker port "$project-registry" 5000/tcp)
curl -fsS --retry 10 --retry-all-errors "http://$registry/v2/" >/dev/null

deploy() (
  export COMPOSE_PROJECT_NAME=$project RELEASE_SHA=$1
  cd "$2"
  local tag="$registry/$project:$1" ref
  docker build --build-arg "RELEASE_SHA=$1" -t "$tag" .
  docker push "$tag"
  ref=$(docker image inspect --format '{{index .RepoDigests 0}}' "$tag")
  [[ $ref == "$registry/$project@sha256:"* ]]
  docker image rm "$tag"
  docker pull "$ref"
  local -a compose=(docker compose --project-name "$project" --env-file "$server_config/compose.env"
                    -f compose.yaml -f compose.release.yaml)
  pin_release_image "$ref"
  "${compose[@]}" pull --policy missing caddy
  activate_services "${compose[@]}"
  [[ $(docker inspect --format '{{.Config.Image}}' "$("${compose[@]}" ps -q app)") == "$ref" ]]
)

check_https() {
  curl --fail --silent --show-error --retry 8 --retry-all-errors --retry-delay 1 \
    --cacert "$fixture/root.crt" -H "Origin: $web" "$api/api/release" |
    jq -e --arg sha "$1" '.sha == $sha' >/dev/null
}

deploy "$first" "$fixture/first"
compose "$first" "$fixture/first" cp caddy:/data/caddy/pki/authorities/local/root.crt "$fixture/root.crt"
check_https "$first"
compose "$first" "$fixture/first" exec -T app sh -c 'printf synthetic > /data/release-fixture'
for sha in "$second" "$third"; do
  deploy "$sha" "$fixture/upgrade"
  check_https "$sha"
  [[ $(compose "$sha" "$fixture/upgrade" exec -T app cat /data/release-fixture) == synthetic ]]
  compose "$sha" "$fixture/upgrade" cp caddy:/data/caddy/pki/authorities/local/root.crt "$fixture/root-after.crt"
  cmp "$fixture/root.crt" "$fixture/root-after.crt"
done
printf '%s\n' 'Isolated first release and two upgrades verified with existing data and Caddy CA volumes.'
