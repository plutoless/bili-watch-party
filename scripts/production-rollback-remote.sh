#!/usr/bin/env bash
# Exact rollback bindings stay on the host under the existing deployment lock.
set +x
set -euo pipefail
export LC_ALL=C
exec 2>/dev/null
export RELEASE_SHA=$1
app_image=$2 caddy_image=$3
operation=${4:-read}
if [[ $operation == trial-approval || $operation == trial-receipt ]]; then
  [[ ${5:-} == 1ca1d5d51b844999d0be62986e5b000e7071e46c ]] || exit 1
fi
root="$HOME/.local/share/bili-watch-party-deploy"
config="$HOME/.config/bili-watch-party"
lock="$root/deploy.lock"
[[ -f $lock && ! -L $lock && -O $lock ]]
exec 9<"$lock"
case "$operation" in
  read) flock -sn 9 ;;
  prepare|trial-approval|trial-receipt)
    flock -xn 9
    unset DOCKER_HOST DOCKER_CONTEXT
    docker() { command docker --host unix:///var/run/docker.sock "$@"; }
    daemon=$(docker info --format '{{.ID}}')
    [[ -n $daemon ]]
    ;;
  *) exit 1 ;;
esac
read_matches() {
  local expected=$1 output
  shift
  output=$("$@") && [[ $output == "$expected" ]]
}
private_file() {
  [[ -f $1 && ! -L $1 && -O $1 ]] && read_matches 600 stat -c %a -- "$1"
}
digest_stream() { sha256sum | cut -d ' ' -f1; }
digest() { digest_stream <"$1"; }
project_file="$config/compose-project"
private_file "$project_file"
private_file "$config/compose.env"
project=$(<"$project_file")
[[ $project =~ ^[a-z0-9][a-z0-9_-]*$ ]]
export COMPOSE_PROJECT_NAME=$project
select_id() {
  local id
  id=$(docker ps -q --no-trunc --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$1" --filter label=com.docker.compose.config-hash \
    --filter label=com.docker.compose.oneoff=False) &&
    [[ $id =~ ^[0-9a-f]{64}$ ]] && printf '%s\n' "$id"
}
app=$(select_id app)
caddy=$(select_id caddy)
inspect() {
  docker container inspect --format '{{.Image}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.State.StartedAt}}|{{index .Config.Labels "com.docker.compose.project.working_dir"}}|{{range .Mounts}}{{if and (eq .Type "volume") (eq .Destination "/data")}}{{.Name}}|{{end}}{{end}}' "$1"
}
app_state=$(inspect "$app")
caddy_state=$(inspect "$caddy")
IFS='|' read -r ai ar ah ag directory rooms am < <(printf '%s\n' "$app_state")
IFS='|' read -r ci cr ch cg caddy_directory tls cm < <(printf '%s\n' "$caddy_state")
[[ $ai == "$app_image" && $ci == "$caddy_image" && $ar == running && $ah == healthy &&
   $cr == running && -n $ag && -n $cg && -z $am && -z $cm &&
   $directory == "$root/releases/$RELEASE_SHA."* && $caddy_directory == "$directory" &&
   ${directory##*/} != "$directory" && ${directory#"$root/releases/"} != */* &&
   $rooms =~ ^[A-Za-z0-9_.-]+$ && $tls =~ ^[A-Za-z0-9_.-]+$ ]]
read_matches "$directory" realpath -- "$directory"
read_matches "$app_image" docker image inspect --format '{{.Id}}' "$app_image"
read_matches "$caddy_image" docker image inspect --format '{{.Id}}' "$caddy_image"
marker() { docker exec "$app" /usr/bin/printenv RELEASE_SHA; }
read_matches "$RELEASE_SHA" marker
rtc_marker=$(docker inspect --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "BILI_RTC_RUNTIME"}}set{{end}}{{end}}' "$app")
[[ -z $rtc_marker ]]
host_env="$config/compose.env"
host_digest=$(digest "$host_env")
r2='' r2_digest=null r2_selector_identity=''
r2_selector="$directory/.ci-r2"
read_r2_selector() {
  local found identity
  # A successful directory scan distinguishes absence from a failed read.
  found=$(find "$directory" -mindepth 1 -maxdepth 1 -name .ci-r2 -print) || return 1
  [[ -n $found ]] || return 0
  [[ $found == "$r2_selector" && -f $found && ! -L $found && -O $found ]] &&
    identity=$(stat -c '%d:%i' -- "$found") &&
    [[ $identity =~ ^[0-9]+:[0-9]+$ ]] && printf '%s\n' "$identity"
}
if [[ $operation != read ]]; then r2_selector_identity=$(read_r2_selector); fi
compose=(docker compose --project-name "$project" --env-file "$host_env")
if [[ ( $operation == read && -e $r2_selector ) ||
      ( $operation != read && -n $r2_selector_identity ) ]]; then
  r2="$root/r2-config/${directory##*/}.env"
  private_file "$r2"
  r2_digest=$(digest "$r2")
  compose+=(--env-file "$r2")
fi
unset AGORA_APP_ID AGORA_APP_CERTIFICATE MEDIA_ORIGIN R2_ACCOUNT_ID R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
export BILI_RTC_ROLLBACK_APP_IMAGE=$app_image BILI_RTC_ROLLBACK_CADDY_IMAGE=$caddy_image
cd -- "$directory"
{
  "${compose[@]}" -f "$directory/compose.yaml" -f "$directory/compose.release.yaml" \
    -f "$directory/compose.rtc.rollback.yaml" config --format json &&
  docker inspect --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "MEDIA_ORIGIN" "R2_ACCOUNT_ID" "R2_BUCKET" "R2_ACCESS_KEY_ID" "R2_SECRET_ACCESS_KEY"}}{{println (json .)}}{{end}}{{end}}' "$app"
} | jq -ces --arg app "$app_image" --arg caddy "$caddy_image" --arg rooms "$rooms" --arg tls "$tls" '
  .[0] as $compose |
  (.[1:] | map(index("=") as $i | {key: .[:$i], value: .[$i + 1:]}) | from_entries) as $live |
  length == 6 and ($live|length) == 5 and
  $compose.services.app.image == $app and $compose.services.caddy.image == $caddy and
  $compose.volumes.rooms.name == $rooms and $compose.volumes.tls.name == $tls and
  ($compose.services.app.environment | has("BILI_RTC_RUNTIME") | not) and
  ($compose.services.app.environment | with_entries(select(.key | IN(
    "MEDIA_ORIGIN","R2_ACCOUNT_ID","R2_BUCKET","R2_ACCESS_KEY_ID","R2_SECRET_ACCESS_KEY")))) == $live
' >/dev/null
verify_retained_digests() {
  read_matches "$host_digest" digest "$host_env" &&
    { [[ -z $r2 ]] || read_matches "$r2_digest" digest "$r2"; }
}
verify_unchanged() {
  read_matches "$RELEASE_SHA" marker &&
    read_matches "$caddy" select_id caddy && read_matches "$caddy_state" inspect "$caddy" &&
    read_matches "$app" select_id app && read_matches "$app_state" inspect "$app" &&
    read_matches '' docker inspect --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "BILI_RTC_RUNTIME"}}set{{end}}{{end}}' "$app" &&
    { [[ $operation == read ]] || read_matches "$daemon" docker info --format '{{.ID}}'; }
}
verify_retained_digests
verify_unchanged
printf '%s\n' rollback-backend-v1
if [[ $operation != read ]]; then
  IFS= read -r -n 129 deployment
  [[ $deployment =~ ^dpl_[A-Za-z0-9]+$ && ${#deployment} -lt 129 ]]
  [[ -d $config && ! -L $config && -O $config ]]
  read_matches 700 stat -c %a -- "$config"
  render_draft() {
    printf '%s\0' "$project" "$RELEASE_SHA" "$directory" "$app_image" "$caddy_image" \
      "$host_digest" "$r2_digest" "$rooms" "$tls" "$deployment" |
      jq -Rs '
        split("\u0000") |
        {status: "unapproved-rollback-draft", project: .[0],
         rollback: {release: .[1], directory: .[2], image: .[3], caddyImage: .[4],
           composeEnvSha256: .[5], r2EnvSha256: (.[6] | if . == "null" then null else . end),
           roomsVolume: .[7], tlsVolume: .[8], webDeployment: .[9]}}
      '
  }
  if [[ $operation == trial-receipt ]]; then
    unset draft_bytes approval_bytes expected
    # Preserve every trailing byte and propagate a serializer failure separately.
    draft_bytes=$(render_draft && printf '\037')
    draft_bytes=${draft_bytes%$'\037'}
  else
    umask 077
    draft=$(mktemp -- "$config/.rtc-rollback-unapproved.XXXXXXXX")
    trap 'rm -f -- "$draft"' EXIT
    render_draft >"$draft"
  fi
  verify_unchanged
  private_file "$project_file" &&
    read_matches "$project" cat -- "$project_file" &&
    read_matches "$directory" realpath -- "$directory" &&
    private_file "$host_env" &&
    read_matches "$r2_selector_identity" read_r2_selector &&
    { [[ -z $r2 ]] || { private_file "$r2" && read_matches "$r2" realpath -- "$r2"; }; } &&
    verify_retained_digests || exit 1
  prepared="$config/rtc-rollback-unapproved.json"
  if [[ $operation == prepare ]]; then
    mv -fT -- "$draft" "$prepared"
    printf '%s\n' rollback-draft-v1
    exit
  fi

  render_approval() {
    jq -ec \
      --arg release "$1" \
      --arg imageRef ghcr.io/plutoless/bili-watch-party@sha256:e2ba8bc786aab8fa7bd8b7f1e06f8dce0e13665c1c2973291e25d8c50ef6f09b \
      --arg imageId sha256:06e50568454de4bb2a588b5e34bd2724f33d080b191e07ebafef5a6098f0f635 \
      --arg manifestSha256 5fbf4e31ac6d9e57511ba8daf7bedd327a8f9631b531bd7ba91acd2dc4322437 \
      '{ $release, project, $imageRef, $imageId, $manifestSha256, rollback }'
  }
  approval="$config/rtc-release.json"
  if [[ $operation == trial-receipt ]]; then
    private_file "$prepared" && printf '%s' "$draft_bytes" | cmp -s -- "$prepared" - || exit 1
    approval_bytes=$(printf '%s' "$draft_bytes" | render_approval "$5" && printf '\037')
    approval_bytes=${approval_bytes%$'\037'}
    expected=$(printf '%s' "$approval_bytes" | digest_stream)
    [[ $expected =~ ^[0-9a-f]{64}$ ]]
    private_file "$approval" && printf '%s' "$approval_bytes" | cmp -s -- "$approval" - &&
      read_matches "$expected" digest "$approval" || exit 1
    printf 'rtc-trial-receipt-v1:%s\n' "$expected"
    exit
  fi

  private_file "$prepared" && cmp -s -- "$prepared" "$draft" || exit 1
  candidate=$(mktemp -- "$config/.rtc-release.XXXXXXXX")
  trap 'rm -f -- "$draft" "$candidate"' EXIT
  render_approval "$5" <"$draft" >"$candidate"
  private_file "$candidate"
  expected=$(digest "$candidate")
  [[ $expected =~ ^[0-9a-f]{64}$ ]]
  if [[ $operation == trial-approval && ! -e $approval && ! -L $approval ]]; then
    ln -T -- "$candidate" "$approval"
  fi
  # Existing files, including an interrupted install, earn the same exact readback.
  private_file "$approval" && cmp -s -- "$approval" "$candidate" &&
    read_matches "$expected" digest "$approval" || exit 1
  printf '%s\n' rtc-trial-approval-v1
fi
