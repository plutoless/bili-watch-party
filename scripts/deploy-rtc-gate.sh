# Sourced by deploy-backend.sh only for an explicitly approved RTC release.

rtc_manifest=cc20551bb9ae38de6b446fe6a44ff875f447cb0031c653c468e9e6bdb25c434a
rtc_scratch=/tmp:rw,exec,nosuid,nodev,size=192m,mode=1777
rtc_probe_key=00000000000000000000000000000000

file_digest() {
  local digest
  digest=$(sha256sum <"$1") || return 1
  printf '%s\n' "${digest%% *}"
}

prepare_rtc_release() {
  local approval="$config/rtc-release.json" root="${release%/*}" rollback_dir rollback_sha rollback_image
  local app_id caddy_id caddy_image rooms_volume tls_volume rollback_r2
  [[ $rtc_approval =~ ^[0-9a-f]{64}$ && -d $config && ! -L $config && -O $config &&
     $(private_mode "$config") == 700 && -f $approval && ! -L $approval && -O $approval &&
     $(private_mode "$approval") == 600 && $(file_digest "$approval") == "$rtc_approval" ]] ||
    fail 'Missing or invalid RTC release approval.'
  jq -e --arg sha "$RELEASE_SHA" --arg project "$COMPOSE_PROJECT_NAME" \
    --arg manifest "$rtc_manifest" --arg web "$rtc_prior" '
      .release == $sha and .project == $project and .manifestSha256 == $manifest and
      (.bundleDir | test("^/[A-Za-z0-9._/-]+$")) and
      .rollback.webDeployment == $web and
      (.rollback.release | test("^[0-9a-f]{40}$")) and
      (.rollback.image | test("^sha256:[0-9a-f]{64}$")) and
      (.rollback.roomsVolume | test("^[A-Za-z0-9_.-]+$")) and
      (.rollback.tlsVolume | test("^[A-Za-z0-9_.-]+$")) and
      (.rollback.composeEnvSha256 | test("^[0-9a-f]{64}$")) and
      (.rollback.r2EnvSha256 == null or (.rollback.r2EnvSha256 | test("^[0-9a-f]{64}$")))
    ' "$approval" >/dev/null 2>&1 || fail 'RTC release approval does not match this release or rollback.'
  BILI_RTC_BUNDLE_HOST_DIR=$(jq -er '.bundleDir' "$approval")
  [[ -d $BILI_RTC_BUNDLE_HOST_DIR && $(realpath -- "$BILI_RTC_BUNDLE_HOST_DIR") == "$BILI_RTC_BUNDLE_HOST_DIR" ]] ||
    fail 'Approved RTC bundle directory is unavailable.'
  export BILI_RTC_BUNDLE_HOST_DIR BILI_RTC_RUNTIME_SHA256=$rtc_manifest
  [[ $(docker version --format '{{.Server.Os}}/{{.Server.Arch}}') == linux/arm64 ]] ||
    fail 'RTC bundle requires a Linux ARM64 deployment host.'

  rollback_dir=$(jq -er '.rollback.directory' "$approval")
  rollback_sha=$(jq -er '.rollback.release' "$approval")
  rollback_image=$(jq -er '.rollback.image' "$approval")
  rooms_volume=$(jq -er '.rollback.roomsVolume' "$approval")
  tls_volume=$(jq -er '.rollback.tlsVolume' "$approval")
  [[ $rollback_dir == "$root/$rollback_sha."* && -d $rollback_dir &&
     ${rollback_dir#"$root/"} != */* && $(realpath -- "$rollback_dir") == "$rollback_dir" &&
     -r $rollback_dir/compose.yaml && -r $rollback_dir/compose.release.yaml &&
     $(file_digest "$config/compose.env") == "$(jq -er '.rollback.composeEnvSha256' "$approval")" ]] ||
    fail 'RTC rollback release or host configuration has not been verified.'

  local -a rollback=(docker compose --project-name "$COMPOSE_PROJECT_NAME" --env-file "$config/compose.env")
  if [[ -e $rollback_dir/.ci-r2 ]]; then
    rollback_r2="${root%/*}/r2-config/${rollback_dir##*/}.env"
    [[ -f $rollback_r2 && ! -L $rollback_r2 && -O $rollback_r2 && $(private_mode "$rollback_r2") == 600 &&
       $(file_digest "$rollback_r2") == "$(jq -er '.rollback.r2EnvSha256' "$approval")" &&
       -n $r2_file ]] && cmp -s "$rollback_r2" "$r2_file" ||
      fail 'RTC rollback requires the retained compatible R2 configuration.'
    rollback+=(--env-file "$rollback_r2")
  else
    [[ -z $r2_file && $(jq -r '.rollback.r2EnvSha256' "$approval") == null ]] ||
      fail 'RTC rollback requires the retained compatible host media configuration.'
  fi
  rollback+=(-f "$rollback_dir/compose.yaml" -f "$rollback_dir/compose.release.yaml")
  app_id=$(RELEASE_SHA=$rollback_sha "${rollback[@]}" ps -q --no-trunc app 2>/dev/null) &&
    caddy_id=$(RELEASE_SHA=$rollback_sha "${rollback[@]}" ps -q --no-trunc caddy 2>/dev/null) &&
    caddy_image=$(docker image inspect --format '{{.Id}}' caddy:2-alpine) ||
    fail 'RTC rollback containers are unavailable.'
  [[ $app_id =~ ^[0-9a-f]{64}$ && $caddy_id =~ ^[0-9a-f]{64}$ &&
     $caddy_image =~ ^sha256:[0-9a-f]{64}$ &&
     $(docker image inspect --format '{{.Id}}' "$COMPOSE_PROJECT_NAME-app:$rollback_sha") == "$rollback_image" &&
     $(docker inspect --format '{{.Image}} {{index .Config.Labels "com.docker.compose.project.working_dir"}}{{range .Config.Env}}{{if eq . "BILI_RTC_RUNTIME=owned"}} RTC{{end}}{{end}}' "$app_id") == "$rollback_image $rollback_dir" &&
     $(docker inspect --format '{{.Image}} {{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$caddy_id") == "$caddy_image $rollback_dir" &&
     $(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$app_id") == "$rooms_volume" &&
     $(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$caddy_id") == "$tls_volume" ]] ||
    fail 'RTC rollback image or live volume identity has not been verified.'

  compose+=(-f compose.rtc.yaml)
  # The default-off release may already be running at this SHA. Preserve its
  # retained rollback tag by probing and reusing that exact image in this case.
  if [[ $rollback_sha == "$RELEASE_SHA" ]]; then rtc_reuse_image=$rollback_image; fi
  AGORA_APP_ID=$rtc_probe_key AGORA_APP_CERTIFICATE=$rtc_probe_key "${compose[@]}" config --format json 2>/dev/null |
    jq -e --arg rooms "$rooms_volume" --arg tls "$tls_volume" '
      .volumes.rooms.name == $rooms and .volumes.tls.name == $tls and
      (.services.caddy.environment | has("AGORA_APP_ID") or has("AGORA_APP_CERTIFICATE") | not)
    ' >/dev/null 2>&1 || fail 'RTC configuration would change the rollback volumes or signing boundary.'
}

check_rtc_candidate() {
  local candidate loader
  candidate=$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Id}}' "$COMPOSE_PROJECT_NAME-app:$RELEASE_SHA") ||
    fail 'RTC candidate App image is unavailable.'
  [[ $candidate =~ ^linux/arm64\ (sha256:[0-9a-f]{64})$ ]] ||
    fail 'RTC candidate is not an exact Linux ARM64 App image.'
  candidate=${BASH_REMATCH[1]}
  [[ -z $rtc_reuse_image || $candidate == "$rtc_reuse_image" ]] || fail 'RTC rollback image tag changed.'
  loader=$(file_digest "$release/src/rtc-runtime.js")
  # The shipped runtime probe checks the manifest and members, the real ABI,
  # and loader resolution without launching a publisher or using real signing input.
  docker run --rm --pull=never --network none --read-only --user 1000:1000 --tmpfs "$rtc_scratch" \
    --cap-drop ALL --security-opt no-new-privileges \
    --mount "type=bind,src=$BILI_RTC_BUNDLE_HOST_DIR,dst=/opt/bili-rtc,readonly" \
    -e BILI_RTC_RUNTIME=owned -e BILI_RTC_RUNTIME_SHA256 \
    -e "AGORA_APP_ID=$rtc_probe_key" -e "AGORA_APP_CERTIFICATE=$rtc_probe_key" \
    "$candidate" /bin/sh -ec 'printf "%s  /app/src/rtc-runtime.js\n" "$1" | sha256sum -c -; exec node src/server.js --check-rtc-runtime --require-playback-receipts' \
    sh "$loader" >/dev/null 2>&1 || fail 'RTC candidate bundle, App loader or ABI verification failed.'
}
