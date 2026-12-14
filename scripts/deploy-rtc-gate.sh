# Sourced by deploy-backend.sh only for an explicitly approved RTC release.

rtc_manifest=cc20551bb9ae38de6b446fe6a44ff875f447cb0031c653c468e9e6bdb25c434a
rtc_scratch=/tmp:rw,exec,nosuid,nodev,size=192m,mode=1777
rtc_probe_key=00000000000000000000000000000000
rtc_owner_activation=false

file_digest() {
  local digest
  digest=$(sha256sum <"$1") || return 1
  printf '%s\n' "${digest%% *}"
}

rtc_read_matches() {
  local expected=$1 observed
  shift
  observed=$("$@") && [[ $observed == "$expected" ]]
}

bind_owner_rtc_candidate() {
  local platform store
  local -a pins
  IFS=' ' read -r -a pins < <(item116_successor_pins) &&
    [[ ${#pins[@]} == 3 && $rtc_image_ref == "${pins[0]}" && $rtc_image_id == "${pins[1]}" &&
     $rtc_manifest == "${pins[2]}" ]] || fail 'RTC approval does not match the exact Item 116 artifact.'
  unset DOCKER_HOST DOCKER_CONTEXT
  docker() { pinned_placement_docker "$@"; }
  placement_daemon=$(docker info --format '{{.ID}}') && [[ -n $placement_daemon ]] &&
    platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}') && [[ $platform == linux/amd64 ]] &&
    rtc_owner_store_snapshot=$(placement_store_snapshot) &&
    store=$(placement_store "$rtc_owner_store_snapshot" "$placement_daemon") ||
    fail 'RTC activation requires the pinned Linux AMD64 daemon and a known local image store.'
  rtc_owner_daemon_image_id=$rtc_image_id
  # The immutable single registry manifest commits to the approved OCI config.
  if [[ $store == containerd ]]; then rtc_owner_daemon_image_id=${rtc_image_ref##*@}; fi
}

owner_rtc_store_matches() {
  local current
  current=$(placement_store_snapshot) && [[ $current == "$rtc_owner_store_snapshot" ]]
}

require_owner_rtc_image() {
  placement_image_matches "$rtc_image_ref" "$rtc_owner_daemon_image_id" && owner_rtc_store_matches ||
    fail 'RTC activation image or deployment daemon no longer matches the approved candidate.'
}

cached_release_image() {
  local ref=$1 id=$2 platform=$3 actual
  actual=$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Id}}' "$ref" 2>/dev/null) &&
    [[ $actual == "$platform $id" || $actual == "$platform ${ref##*@}" ]] &&
    docker image inspect --format '{{json .RepoDigests}}' "$ref" 2>/dev/null |
      jq -e --arg ref "$ref" 'type == "array" and index($ref) != null' >/dev/null
}

prepare_rtc_release() {
  local approval="$config/rtc-release.json" root="${release%/*}" rollback_dir rollback_sha rollback_image
  local approval_bytes approval_digest approval_fields
  local app_id caddy_id rollback_caddy_image rollback_r2 rollback_env_digest rollback_r2_digest
  local platform=linux/arm64 platform_label=ARM64
  [[ $rtc_approval =~ ^[0-9a-f]{64}$ && -d $config && ! -L $config && -O $config &&
     -f $approval && ! -L $approval && -O $approval ]] &&
    rtc_read_matches 700 private_mode "$config" &&
    rtc_read_matches 600 private_mode "$approval" ||
    fail 'Missing or invalid RTC release approval.'
  # Read through EOF without stripping trailing newlines. A NUL terminator is invalid JSON.
  { if IFS= read -r -d '' approval_bytes; then fail 'Missing or invalid RTC release approval.'; fi; } \
    2>/dev/null <"$approval" || fail 'Missing or invalid RTC release approval.'
  approval_digest=$(printf '%s' "$approval_bytes" | sha256sum) &&
    [[ ${approval_digest%% *} == "$rtc_approval" ]] || fail 'Missing or invalid RTC release approval.'
  approval_fields=$(printf '%s' "$approval_bytes" | jq -ers --arg sha "$RELEASE_SHA" --arg project "$COMPOSE_PROJECT_NAME" \
    --arg manifest "$rtc_manifest" --arg web "$rtc_prior" '
      select(length == 1) | .[0] | select(
      .release == $sha and .project == $project and
      (if has("imageRef") or has("imageId") then
         (has("bundleDir") | not) and
         (.imageRef | test("\\Aghcr[.]io/plutoless/bili-watch-party@sha256:[0-9a-f]{64}\\z")) and
         (.imageId | test("\\Asha256:[0-9a-f]{64}\\z")) and
         (.manifestSha256 | test("\\A[0-9a-f]{64}\\z"))
       else
         .manifestSha256 == $manifest and (.bundleDir | test("\\A/[A-Za-z0-9._/-]+\\z"))
       end) and
      .rollback.webDeployment == $web and
      (.rollback.directory | length > 0 and (test("[[:cntrl:]]") | not)) and
      (.rollback.release | test("\\A[0-9a-f]{40}\\z")) and
      (.rollback.image | test("\\Asha256:[0-9a-f]{64}\\z")) and
      (.rollback.caddyImage | test("\\Asha256:[0-9a-f]{64}\\z")) and
      (.rollback.roomsVolume | test("\\A[A-Za-z0-9_.-]+\\z")) and
      (.rollback.tlsVolume | test("\\A[A-Za-z0-9_.-]+\\z")) and
      (.rollback.composeEnvSha256 | test("\\A[0-9a-f]{64}\\z")) and
      (.rollback.r2EnvSha256 == null or (.rollback.r2EnvSha256 | test("\\A[0-9a-f]{64}\\z")))) |
      [(.imageRef // "-"), (.imageId // "-"), .manifestSha256, (.bundleDir // "-"),
       .rollback.directory, .rollback.release, .rollback.image, .rollback.caddyImage, .rollback.roomsVolume,
       .rollback.tlsVolume, .rollback.composeEnvSha256, (.rollback.r2EnvSha256 // "null"),
       (.unpackedBytes // "rtc"), (.compressedBytes // 4294967296)] | join("\t")
    ' 2>/dev/null) || fail 'RTC release approval does not match this release or rollback.'
  IFS=$'\t' read -r rtc_image_ref rtc_image_id rtc_manifest BILI_RTC_BUNDLE_HOST_DIR \
    rollback_dir rollback_sha rollback_image rollback_caddy_image rtc_rooms_volume \
    rtc_tls_volume rollback_env_digest rollback_r2_digest rtc_unpacked rtc_compressed < <(printf '%s\n' "$approval_fields")
  [[ ( $rtc_unpacked == rtc || $rtc_unpacked =~ ^[1-9][0-9]{0,10}$ ) && $rtc_compressed =~ ^[1-9][0-9]{0,10}$ ]] ||
    fail 'Invalid approved image size.'
  if [[ $rtc_owner_activation == true ]]; then
    bind_owner_rtc_candidate
    placement_size=rtc
    if placement_image_matches "$rtc_image_ref" "$rtc_owner_daemon_image_id"; then placement_size=0; fi
    placement_space before "$placement_size" || fail 'Insufficient image placement headroom.'
  fi
  if [[ $rtc_image_ref == - ]]; then
    rtc_image_ref=
    [[ -d $BILI_RTC_BUNDLE_HOST_DIR && $(realpath -- "$BILI_RTC_BUNDLE_HOST_DIR" 2>/dev/null) == "$BILI_RTC_BUNDLE_HOST_DIR" ]] ||
      fail 'Approved RTC bundle directory is unavailable.'
    export BILI_RTC_BUNDLE_HOST_DIR
  else
    unset BILI_RTC_BUNDLE_HOST_DIR
    platform=linux/amd64
    platform_label=AMD64
  fi
  export BILI_RTC_RUNTIME_SHA256=$rtc_manifest
  rtc_read_matches "$platform" docker version --format '{{.Server.Os}}/{{.Server.Arch}}' 2>/dev/null ||
    fail "RTC bundle requires a Linux $platform_label deployment host."

  [[ $rollback_dir == "$root/$rollback_sha."* && -d $rollback_dir &&
     ${rollback_dir#"$root/"} != */* && -r $rollback_dir/compose.yaml && -r $rollback_dir/compose.release.yaml ]] &&
    rtc_read_matches "$rollback_dir" realpath -- "$rollback_dir" 2>/dev/null ||
    fail 'RTC rollback release or host configuration has not been verified.'

  # Compose reopens env files on each invocation. Verify the private copies
  # used for both projections and recreation, away from the Docker build context.
  rtc_env_dir=$(mktemp -d "$config/.rtc-inputs.XXXXXXXX" 2>/dev/null) ||
    fail 'Cannot capture private RTC configuration.'
  trap 'rm -rf -- "$rtc_env_dir" 2>/dev/null' EXIT
  local host_env="$rtc_env_dir/compose.env" ci_env="$rtc_env_dir/r2.env"
  cat "$config/compose.env" 2>/dev/null >"$host_env" &&
    chmod 0400 "$host_env" 2>/dev/null &&
    [[ $(file_digest "$host_env" 2>/dev/null) == "$rollback_env_digest" ]] ||
    fail 'RTC rollback release or host configuration has not been verified.'

  local -a rtc_env_files=(--env-file "$host_env")
  if [[ -e $rollback_dir/.ci-r2 ]]; then
    rollback_r2="${root%/*}/r2-config/${rollback_dir##*/}.env"
    [[ -f $rollback_r2 && ! -L $rollback_r2 && -O $rollback_r2 && -n $r2_file ]] &&
      rtc_read_matches 600 private_mode "$rollback_r2" &&
      cat "$r2_file" 2>/dev/null >"$ci_env" &&
      chmod 0400 "$ci_env" 2>/dev/null &&
      [[ $(file_digest "$ci_env" 2>/dev/null) == "$rollback_r2_digest" ]] &&
      cmp -s "$rollback_r2" "$ci_env" ||
      fail 'RTC rollback requires the retained compatible R2 configuration.'
    rtc_env_files+=(--env-file "$ci_env")
  else
    [[ -z $r2_file && $rollback_r2_digest == null ]] ||
      fail 'RTC rollback requires the retained compatible host media configuration.'
  fi
  local -x BILI_RTC_ROLLBACK_APP_IMAGE=$rollback_image BILI_RTC_ROLLBACK_CADDY_IMAGE=$rollback_caddy_image
  local -a rollback=(docker compose --project-name "$COMPOSE_PROJECT_NAME" "${rtc_env_files[@]}"
    -f "$rollback_dir/compose.yaml" -f "$rollback_dir/compose.release.yaml" -f "$release/compose.rtc.rollback.yaml")
  app_id=$(RELEASE_SHA=$rollback_sha "${rollback[@]}" ps -q --no-trunc app 2>/dev/null) &&
    caddy_id=$(RELEASE_SHA=$rollback_sha "${rollback[@]}" ps -q --no-trunc caddy 2>/dev/null) ||
    fail 'RTC rollback containers are unavailable.'
  [[ $app_id =~ ^[0-9a-f]{64}$ && $caddy_id =~ ^[0-9a-f]{64}$ ]] &&
    rtc_read_matches "$rollback_image" docker image inspect --format '{{.Id}}' "$rollback_image" 2>/dev/null &&
    rtc_read_matches "$rollback_caddy_image" docker image inspect --format '{{.Id}}' "$rollback_caddy_image" 2>/dev/null &&
    rtc_read_matches "$rollback_image running healthy $rollback_dir" docker inspect --format '{{.Image}} {{.State.Status}} {{.State.Health.Status}} {{index .Config.Labels "com.docker.compose.project.working_dir"}}{{range .Config.Env}}{{if eq (index (split . "=") 0) "BILI_RTC_RUNTIME"}} RTC{{end}}{{end}}' "$app_id" 2>/dev/null &&
    rtc_read_matches "$rollback_caddy_image running $rollback_dir" docker inspect --format '{{.Image}} {{.State.Status}} {{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$caddy_id" 2>/dev/null &&
    rtc_read_matches "$rtc_rooms_volume" docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$app_id" 2>/dev/null &&
    rtc_read_matches "$rtc_tls_volume" docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$caddy_id" 2>/dev/null ||
    fail 'RTC rollback image or live volume identity has not been verified.'

  # Credentials only flow over the local pipe. Inspect only the media keys and
  # split each entry at its first "=" so padding and other characters survive.
  unset rtc_verified_media
  rtc_verified_media=$({
    RELEASE_SHA=$rollback_sha "${rollback[@]}" config --format json &&
      docker inspect --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "MEDIA_ORIGIN" "R2_ACCOUNT_ID" "R2_BUCKET" "R2_ACCESS_KEY_ID" "R2_SECRET_ACCESS_KEY"}}{{println (json .)}}{{end}}{{end}}' "$app_id"
  } 2>/dev/null | jq -ces --arg app "$rollback_image" --arg caddy "$rollback_caddy_image" \
    --arg rooms "$rtc_rooms_volume" --arg tls "$rtc_tls_volume" '
      .[0] as $rollback |
      (.[1:] | map(index("=") as $split | {key: .[:$split], value: .[$split + 1:]}) | from_entries) as $live |
      select(length == 6 and ($live | length) == 5 and
      $rollback.services.app.image == $app and $rollback.services.caddy.image == $caddy and
      $rollback.volumes.rooms.name == $rooms and $rollback.volumes.tls.name == $tls and
      ($rollback.services.app.environment | has("BILI_RTC_RUNTIME") | not) and
      ($rollback.services.app.environment | with_entries(select(.key |
        IN("MEDIA_ORIGIN", "R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY")))) == $live) |
      $live
    ' 2>/dev/null) || fail 'RTC rollback Compose identity or running media configuration does not match.'

  compose+=("${rtc_env_files[@]}")
  # The default-off release may already be running at this SHA. Preserve its
  # retained rollback tag by probing and reusing that exact image in this case.
  if [[ -z $rtc_image_ref && $rollback_sha == "$RELEASE_SHA" ]]; then rtc_reuse_image=$rollback_image; fi
}

pull_rtc_candidate() (
  local RTC_GHCR_DOCKER_CONFIG auth_file daemon reader_user reader_token cleanup_status
  export -n RTC_GHCR_DOCKER_CONFIG reader_user reader_token
  RTC_GHCR_DOCKER_CONFIG=$(mktemp -d "$config/.rtc-ghcr.XXXXXXXX" 2>/dev/null) ||
    fail 'Cannot create private GHCR pull configuration.'
  trap 'cleanup_status=$?
    if ! rm -rf -- "$RTC_GHCR_DOCKER_CONFIG" 2>/dev/null; then
      printf "%s\n" "Cannot remove private GHCR pull configuration."
      if (( cleanup_status == 0 )); then cleanup_status=1; fi
    fi
    exit "$cleanup_status"' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  auth_file=$RTC_GHCR_DOCKER_CONFIG/config.json
  # An inline auth entry prevents Docker from selecting a default credential helper.
  printf '%s\n' '{"auths":{"ghcr.io":{}}}' >"$auth_file" ||
    fail 'Cannot create private GHCR pull configuration.'
  daemon=$(docker info --format '{{.ID}}' 2>/dev/null) && [[ -n $daemon ]] &&
    rtc_read_matches "$daemon" docker --config "$RTC_GHCR_DOCKER_CONFIG" info --format '{{.ID}}' 2>/dev/null ||
    fail 'GHCR pull does not target the deployment daemon.'
  printf '%s\n' 'rtc-ghcr-reader-v1'
  { IFS= read -r reader_user && IFS= read -r reader_token; } 2>/dev/null <&7 &&
    [[ $reader_user =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}$ && $reader_token =~ ^ghp_[A-Za-z0-9]{1,100}$ ]] ||
    fail 'Private GHCR reader credential is unavailable.'
  exec 7<&-
  printf '%s\n' "$reader_token" |
    docker --config "$RTC_GHCR_DOCKER_CONFIG" login ghcr.io --username "$reader_user" --password-stdin >/dev/null 2>&1 ||
    fail 'Private GHCR login failed.'
  unset reader_user reader_token
  [[ -d $RTC_GHCR_DOCKER_CONFIG && ! -L $RTC_GHCR_DOCKER_CONFIG && -O $RTC_GHCR_DOCKER_CONFIG &&
     -f $auth_file && ! -L $auth_file && -O $auth_file ]] &&
    rtc_read_matches 700 private_mode "$RTC_GHCR_DOCKER_CONFIG" &&
    rtc_read_matches "$RTC_GHCR_DOCKER_CONFIG" realpath -- "$RTC_GHCR_DOCKER_CONFIG" 2>/dev/null &&
    rtc_read_matches 600 private_mode "$auth_file" &&
    jq -es 'length == 1 and (.[0] | keys == ["auths"] and (.auths | keys == ["ghcr.io"] and
      (."ghcr.io".auth | type == "string" and length > 0)))' "$auth_file" >/dev/null 2>&1 ||
    fail 'Private GHCR pull configuration is unavailable.'
  local platform=${1:-linux/amd64}
  if [[ ${placement_size:-rtc} != 0 ]]; then
    docker --config "$RTC_GHCR_DOCKER_CONFIG" pull --platform "$platform" "$rtc_image_ref" >/dev/null 2>&1 ||
      fail 'Approved application image pull failed.'
  fi
  if [[ ${2:-} == ordinary ]]; then
    local placed
    placed=$(docker image inspect --format '{{.Id}}' "$rtc_image_ref") &&
      [[ $placed == "$rtc_image_id" || $placed == "${rtc_image_ref##*@}" ]] ||
      fail 'CI App image identity changed.'
    rtc_image_id=$placed
  fi
  rtc_read_matches "$platform $rtc_image_id" docker image inspect \
    --format '{{.Os}}/{{.Architecture}} {{.Id}}' "$rtc_image_ref" 2>/dev/null &&
    docker image inspect --format '{{json .RepoDigests}}' "$rtc_image_id" 2>/dev/null |
      jq -e --arg ref "$rtc_image_ref" 'type == "array" and index($ref) != null' >/dev/null 2>&1 ||
    fail 'Pulled RTC image does not match the approved digest, image ID or Linux AMD64 platform.'
)

check_rtc_candidate() {
  local candidate entrypoint loader overlay=compose.rtc.yaml
  local -a probe_options=(--security-opt no-new-privileges)
  if [[ -n $rtc_image_ref ]]; then
    if [[ $rtc_owner_activation == true ]]; then
      owner_rtc_store_matches || fail 'RTC activation daemon or image store changed before pulling.'
      # The pull helper compares daemon IDs. The approval still binds the OCI config digest.
      rtc_image_id=$rtc_owner_daemon_image_id pull_rtc_candidate
      placement_space after || fail 'Cannot measure placed image.'
      require_owner_rtc_image
      candidate=$rtc_image_ref
    else
      pull_rtc_candidate
      candidate=$rtc_image_id
    fi
    exec 7<&-
    overlay=compose.rtc.registry.yaml
  else
    candidate=$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Id}}' "${app_ref:-${rtc_reuse_image:-$COMPOSE_PROJECT_NAME-app:$RELEASE_SHA}}" 2>/dev/null) ||
      fail 'RTC candidate App image is unavailable.'
    [[ $candidate =~ ^linux/arm64\ (sha256:[0-9a-f]{64})$ ]] ||
      fail 'RTC candidate is not an exact Linux ARM64 App image.'
    candidate=${BASH_REMATCH[1]}
    [[ -z $rtc_reuse_image || $candidate == "$rtc_reuse_image" ]] || fail 'RTC rollback image tag changed.'
    probe_options+=(--mount "type=bind,src=$BILI_RTC_BUNDLE_HOST_DIR,dst=/opt/bili-rtc,readonly")
  fi
  entrypoint=$(file_digest "$release/src/server.js" 2>/dev/null) &&
    loader=$(file_digest "$release/src/rtc-runtime.js" 2>/dev/null) ||
    fail 'RTC release source files are unavailable.'
  # The shipped runtime probe checks the manifest and members, the real ABI,
  # and loader resolution without launching a publisher or using real signing input.
  if [[ $rtc_owner_activation == true ]]; then
    run_placed_loader "$candidate" "$RELEASE_SHA" "$entrypoint" "$loader" standard \
      --platform linux/amd64 --no-healthcheck --log-driver none >/dev/null ||
      fail "RTC candidate release, entrypoint, loader, bundle or ABI verification failed. Probe exited with status $?."
    require_owner_rtc_image
  else
    docker run --rm --pull=never --network none --read-only --user 1000:1000 --tmpfs "$rtc_scratch" \
      --cap-drop ALL "${probe_options[@]}" \
      -e BILI_RTC_RUNTIME=owned -e BILI_RTC_RUNTIME_SHA256 \
      -e "AGORA_APP_ID=$rtc_probe_key" -e "AGORA_APP_CERTIFICATE=$rtc_probe_key" \
      --entrypoint /bin/sh "$candidate" -ec '
        test "$RELEASE_SHA" = "$1"
        printf "%s  /app/src/server.js\n%s  /app/src/rtc-runtime.js\n" "$2" "$3" | sha256sum -c -
        exec node /app/src/server.js --check-rtc-runtime --require-playback-receipts
      ' sh "$RELEASE_SHA" "$entrypoint" "$loader" >/dev/null 2>&1 ||
      fail 'RTC candidate release, entrypoint, loader, bundle or ABI verification failed.'
  fi
  export BILI_RTC_APP_IMAGE=$candidate
  compose+=(-f "$overlay" -f compose.rtc.release.yaml)
  compose_with_rtc_media config --format json 2>/dev/null |
    jq -e --arg rooms "$rtc_rooms_volume" --arg tls "$rtc_tls_volume" --arg image "$candidate" \
      --arg manifest "$rtc_manifest" --arg bundle "${BILI_RTC_BUNDLE_HOST_DIR:-}" --arg api "$api_origin" --arg web "$web_origin" '
      .volumes.rooms.name == $rooms and .volumes.tls.name == $tls and
      .services.app.image == $image and .services.app.entrypoint == ["node", "/app/src/server.js"] and
      .services.app.environment.PUBLIC_ORIGIN == $api and .services.caddy.environment.PUBLIC_ORIGIN == $api and
      .services.app.environment.WEB_ORIGIN == $web and
      .services.app.environment.BILI_RTC_RUNTIME == "owned" and
      .services.app.environment.BILI_RTC_RUNTIME_SHA256 == $manifest and
      (if $bundle == "" then
         all(.services.app.volumes[]?.target;
           . != "/" and . != "/opt" and . != "/opt/bili-rtc" and (startswith("/opt/bili-rtc/") | not))
       else
         ([.services.app.volumes[] | select(.target == "/opt/bili-rtc")] |
          length == 1 and (.[0] | .type == "bind" and .source == $bundle and .read_only == true))
       end) and
      (.services.caddy.environment | has("AGORA_APP_ID") or has("AGORA_APP_CERTIFICATE") | not)
    ' >/dev/null 2>&1 || fail 'RTC Compose image, entrypoint, bundle, rollback volumes or signing boundary do not match.'
}

compose_with_rtc_media() {
  if [[ $rtc_owner_activation == true && $1 == up ]]; then require_owner_rtc_image; fi
  # Process environment wins over dotenv expansion. Reuse the verified media
  # values even when a host expression refers to release-specific variables.
  local -x MEDIA_ORIGIN R2_ACCOUNT_ID R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
  {
    IFS= read -r -d '' MEDIA_ORIGIN &&
      IFS= read -r -d '' R2_ACCOUNT_ID &&
      IFS= read -r -d '' R2_BUCKET &&
      IFS= read -r -d '' R2_ACCESS_KEY_ID &&
      IFS= read -r -d '' R2_SECRET_ACCESS_KEY
  } < <(printf '%s' "$rtc_verified_media" | jq -j '
    [.MEDIA_ORIGIN, .R2_ACCOUNT_ID, .R2_BUCKET, .R2_ACCESS_KEY_ID, .R2_SECRET_ACCESS_KEY][] | ., "\u0000"
  ' 2>/dev/null) || fail 'Cannot reuse verified RTC media configuration.'
  if [[ $1 == up ]]; then
    AGORA_APP_ID=$rtc_app AGORA_APP_CERTIFICATE=$rtc_certificate "${compose[@]}" "$@"
  else
    compose_without_signer "$@"
  fi
}

verify_running_rtc_release() {
  local app_id status expected_mount= running_ref expected_id=$BILI_RTC_APP_IMAGE
  app_id=$(compose_without_signer ps -q --no-trunc app 2>/dev/null) &&
    [[ $app_id =~ ^[0-9a-f]{64}$ ]] || fail 'Enabled RTC App container is unavailable.'
  # App starts its release endpoint only after verifying the owned runtime and
  # signing config. The probe qualified receipts for this exact image and manifest.
  if [[ -z $rtc_image_ref ]]; then
    expected_mount=$'\n'"bind false $BILI_RTC_BUNDLE_HOST_DIR"
  else
    docker inspect --format '{{range .Mounts}}{{println (json .Destination)}}{{end}}' "$app_id" 2>/dev/null |
      jq -se 'all(.[]; . != "/" and . != "/opt" and . != "/opt/bili-rtc" and (startswith("/opt/bili-rtc/") | not))' >/dev/null 2>&1 ||
      fail 'Running App does not match the verified owned RTC release.'
  fi
  if [[ $rtc_owner_activation == true ]]; then
    require_owner_rtc_image
    running_ref=$(docker inspect --format '{{.Config.Image}}' "$app_id" 2>/dev/null) &&
      [[ $running_ref == "$rtc_image_ref" ]] || fail 'Running App does not match the verified owned RTC release.'
    expected_id=$rtc_owner_daemon_image_id
  fi
  status=$(docker inspect --format '{{.Image}} {{.State.Running}} {{.State.Health.Status}} {{.Path}} {{json .Args}}
{{range .Config.Env}}{{if eq . "BILI_RTC_RUNTIME=owned"}}owned{{end}}{{end}}
{{range .Config.Env}}{{if eq (index (split . "=") 0) "BILI_RTC_RUNTIME_SHA256"}}{{.}}{{end}}{{end}}
{{range .Mounts}}{{if eq .Destination "/opt/bili-rtc"}}{{.Type}} {{.RW}} {{.Source}}{{end}}{{end}}' "$app_id" 2>/dev/null) &&
    [[ $status == "$expected_id true healthy node [\"/app/src/server.js\"]
owned
BILI_RTC_RUNTIME_SHA256=$rtc_manifest$expected_mount" ]] ||
    fail 'Running App does not match the verified owned RTC release.'
  if [[ $rtc_owner_activation == true ]]; then
    owner_rtc_store_matches || fail 'RTC activation image or deployment daemon no longer matches the approved candidate.'
  fi
  printf 'Owned RTC verified for App image %s and manifest %s\n' "$expected_id" "$rtc_manifest"
}
