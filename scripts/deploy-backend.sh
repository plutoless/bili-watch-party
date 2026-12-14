#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

release=$1
export RELEASE_SHA=$2
api_origin=$3
web_origin=$4
config="$HOME/.config/bili-watch-party"
rtc_approval=${6:-}
rtc_reuse_image=
rtc_image_ref=
r2_file=${5:-}
unset rtc_app rtc_certificate AGORA_APP_ID AGORA_APP_CERTIFICATE BILI_RTC_APP_IMAGE

fail() { printf '%s\n' "$1"; exit 1; }
private_mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1" 2>/dev/null; }

[[ $RELEASE_SHA =~ ^[0-9a-f]{40}$ && -r $config/compose.env && -r $config/compose-project ]] ||
  fail '后台配置缺失或 SHA 无效。'
COMPOSE_PROJECT_NAME=$(<"$config/compose-project")
[[ $COMPOSE_PROJECT_NAME =~ ^[a-z0-9][a-z0-9_-]*$ ]] || fail 'Compose 项目名无效。'
export COMPOSE_PROJECT_NAME
cd "$release"
compose=(docker compose --project-name "$COMPOSE_PROJECT_NAME")
if [[ -n $r2_file || -n $rtc_approval ]]; then
  # Compose prefers the process environment over the retained env files.
  unset MEDIA_ORIGIN R2_ACCOUNT_ID R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
fi
if [[ -e .ci-r2 || -n $r2_file ]]; then
  r2_dir=${r2_file%/*}
  [[ $r2_file == /* && -f $r2_file && ! -L $r2_file && -O $r2_file &&
     $(private_mode "$r2_file") == 600 && -d $r2_dir && ! -L $r2_dir &&
     -O $r2_dir && $(private_mode "$r2_dir") == 700 ]] ||
    fail '后台 CI R2 配置缺失、归属错误或权限不安全。'
fi
source scripts/deploy-rtc-gate.sh
source scripts/release-compose.sh
if [[ -n $rtc_approval ]]; then
  rtc_prior=${7:-}
  [[ $rtc_prior =~ ^dpl_[A-Za-z0-9]+$ ]] &&
    { IFS= read -r rtc_app && IFS= read -r rtc_certificate; } 2>/dev/null <&8 &&
    [[ $rtc_app =~ ^[0-9a-fA-F]{32}$ && $rtc_certificate =~ ^[0-9a-fA-F]{32}$ ]] ||
    fail 'Missing or invalid RTC signing configuration.'
  exec 8<&-
  prepare_rtc_release
else
  compose+=(--env-file "$config/compose.env")
  if [[ -n $r2_file ]]; then compose+=(--env-file "$r2_file"); fi
fi
compose+=(-f compose.yaml -f compose.release.yaml)

compose_without_signer() {
  if [[ -n ${BILI_RTC_APP_IMAGE:-} ]]; then
    AGORA_APP_ID=$rtc_probe_key AGORA_APP_CERTIFICATE=$rtc_probe_key "${compose[@]}" "$@"
  else
    "${compose[@]}" "$@"
  fi
}

if ! compose_without_signer config --format json 2>/dev/null | jq -e \
  --arg api "$api_origin" --arg web "$web_origin" \
  '.services.app.environment.PUBLIC_ORIGIN == $api and
   .services.caddy.environment.PUBLIC_ORIGIN == $api and
   .services.app.environment.WEB_ORIGIN == $web' >/dev/null 2>&1; then
  fail '后台 Compose 配置无效，或 HTTPS Origin 与 Actions 不一致。'
fi
placement_size=${rtc_unpacked:-rtc}
placement_compressed=${rtc_compressed:-4294967296}
app_ref=
if [[ -z $rtc_image_ref ]]; then
  receipt=$(jq -ers --arg sha "$RELEASE_SHA" '
    select(length == 1) | .[0] | select(.sourceSha == $sha and
      (.imageRef | test("\\Aghcr[.]io/plutoless/bili-watch-party@sha256:[0-9a-f]{64}\\z")) and
      (.imageId | test("\\Asha256:[0-9a-f]{64}\\z")) and (.platform | IN("linux/arm64","linux/amd64")) and
      ([.unpackedBytes,.compressedBytes] | all(type == "number" and . == floor and . > 0 and . < 1e11))) |
      [.imageRef,.imageId,.platform,.unpackedBytes,.compressedBytes] | @tsv' <<<"${BILI_APP_PUBLICATION:-}") ||
    fail 'Missing or mismatched CI App publication.'
  IFS=$'\t' read -r app_ref app_config app_platform placement_size placement_compressed <<<"$receipt"
  rtc_read_matches "$app_platform" docker version --format '{{.Server.Os}}/{{.Server.Arch}}' ||
    fail 'App publication platform differs from deployment daemon.'
fi
daemon=$(docker info --format '{{.ID}}') && [[ -n $daemon ]] &&
  rtc_read_matches "$daemon" docker --host unix:///var/run/docker.sock info --format '{{.ID}}' ||
  fail 'Deployment must target the local image store.'
store=$(docker info --format '{{.DockerRootDir}}') || fail 'Cannot measure deployment image store.'
cached_ref=${app_ref:-$rtc_image_ref}
cached_id=${app_config:-${rtc_owner_daemon_image_id:-${rtc_image_id:-}}}
if cached_release_image "$cached_ref" "$cached_id" "${app_platform:-linux/amd64}"; then
  placement_size=0 placement_compressed=0
fi
if [[ -n $rtc_reuse_image ]]; then
  [[ $placement_size == 0 ]] && rtc_read_matches "$rtc_reuse_image" docker image inspect --format '{{.Id}}' "$app_ref" ||
    fail 'Same-SHA activation requires the serving CI digest.'
fi
space() { python3 -B scripts/release_space.py "$1" "$release" "$store" "$placement_size" "$placement_compressed" 2>&1; }
space before || fail 'Insufficient image placement headroom.'
if [[ -n $app_ref ]]; then
  if [[ $placement_size != 0 ]]; then
    rtc_image_ref=$app_ref rtc_image_id=$app_config pull_rtc_candidate "$app_platform" ordinary
  fi
  exec 7<&-
  pin_release_image "$app_ref"
fi
if ! compose_without_signer pull --policy missing caddy >/dev/null 2>&1; then
  fail '后台镜像构建或拉取失败，现有容器仍在运行。'
fi
if [[ -n $rtc_approval ]]; then check_rtc_candidate; fi
space after || fail 'Cannot measure placed image.'
printf '%s\n' '后台更新与 Compose 健康检查'
if [[ -n $rtc_approval ]]; then
  activate_services compose_with_rtc_media >/dev/null 2>&1 ||
    fail 'Compose 启动或健康检查失败，请在后台主机检查服务。'
  verify_running_rtc_release
elif ! activate_services "${compose[@]}" >/dev/null 2>&1; then
  fail 'Compose 启动或健康检查失败，请在后台主机检查服务。'
fi
printf 'Compose 健康检查通过 %s\n' "$RELEASE_SHA"
