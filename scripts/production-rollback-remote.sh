#!/usr/bin/env bash
# Read-only under pinned SSH. Exact rollback bindings stay on the host.
set +x
set -euo pipefail
export LC_ALL=C
exec 2>/dev/null
export RELEASE_SHA=$1
app_image=$2 caddy_image=$3
root="$HOME/.local/share/bili-watch-party-deploy"
config="$HOME/.config/bili-watch-party"
lock="$root/deploy.lock"
[[ -f $lock && ! -L $lock && -O $lock ]]
exec 9<"$lock"
flock -sn 9
private_file() {
  [[ -f $1 && ! -L $1 && -O $1 && $(stat -c %a -- "$1") == 600 ]]
}
digest() { sha256sum <"$1" | cut -d ' ' -f1; }
private_file "$config/compose-project"
private_file "$config/compose.env"
project=$(<"$config/compose-project")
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
   $(realpath -- "$directory") == "$directory" &&
   $rooms =~ ^[A-Za-z0-9_.-]+$ && $tls =~ ^[A-Za-z0-9_.-]+$ ]]
[[ $(docker image inspect --format '{{.Id}}' "$app_image") == "$app_image" &&
   $(docker image inspect --format '{{.Id}}' "$caddy_image") == "$caddy_image" ]]
marker() { docker exec "$app" /usr/bin/printenv RELEASE_SHA; }
[[ $(marker) == "$RELEASE_SHA" ]]
rtc_marker=$(docker inspect --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "BILI_RTC_RUNTIME"}}set{{end}}{{end}}' "$app")
[[ -z $rtc_marker ]]
host_env="$config/compose.env"
host_digest=$(digest "$host_env")
r2='' r2_digest=null
compose=(docker compose --project-name "$project" --env-file "$host_env")
if [[ -e $directory/.ci-r2 ]]; then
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
[[ $(digest "$host_env") == "$host_digest" ]]
if [[ -n $r2 ]]; then [[ $(digest "$r2") == "$r2_digest" ]]; fi
[[ $(marker) == "$RELEASE_SHA" && $(select_id caddy) == "$caddy" && $(inspect "$caddy") == "$caddy_state" &&
   $(select_id app) == "$app" && $(inspect "$app") == "$app_state" ]]
printf '%s\n' rollback-backend-v1
