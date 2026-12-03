#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

release=$1
export RELEASE_SHA=$2
api_origin=$3
web_origin=$4
rtc_mode=${6:-incumbent}
config="$HOME/.config/bili-watch-party"

fail() { printf '%s\n' "$1"; exit 1; }

[[ $RELEASE_SHA =~ ^[0-9a-f]{40}$ && -r $config/compose.env && -r $config/compose-project ]] ||
  fail '后台配置缺失或 SHA 无效。'
COMPOSE_PROJECT_NAME=$(<"$config/compose-project")
[[ $COMPOSE_PROJECT_NAME =~ ^[a-z0-9][a-z0-9_-]*$ ]] || fail 'Compose 项目名无效。'
export COMPOSE_PROJECT_NAME
cd "$release"
compose=(docker compose --project-name "$COMPOSE_PROJECT_NAME" --env-file "$config/compose.env")
if [[ -e .ci-r2 || -n ${5:-} ]]; then
  r2_file=${5:-}
  r2_dir=${r2_file%/*}
  private_mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1" 2>/dev/null; }
  [[ $r2_file == /* && -f $r2_file && ! -L $r2_file && -O $r2_file &&
     $(private_mode "$r2_file") == 600 && -d $r2_dir && ! -L $r2_dir &&
     -O $r2_dir && $(private_mode "$r2_dir") == 700 ]] ||
    fail '后台 CI R2 配置缺失、归属错误或权限不安全。'
  # Compose prefers the process environment over either env file.
  unset MEDIA_ORIGIN R2_ACCOUNT_ID R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
  compose+=(--env-file "$r2_file")
fi
compose+=(-f compose.yaml -f compose.release.yaml)
case "$rtc_mode" in
  incumbent) [[ ! -e .ci-rtc ]] || fail '已标记的 RTC 发布必须使用其已批准的运行时配置。' ;;
  owned) compose+=(-f compose.rtc.yaml) ;;
  *) fail 'RTC 发布模式无效。' ;;
esac

if ! runtime_pin=$("${compose[@]}" config --format json 2>/dev/null | jq -er \
  --arg api "$api_origin" --arg web "$web_origin" --arg rtc "$rtc_mode" \
  'select(.services.app.environment.PUBLIC_ORIGIN == $api and
   .services.caddy.environment.PUBLIC_ORIGIN == $api and
   .services.app.environment.WEB_ORIGIN == $web) |
   if $rtc == "owned" then
     select(.services.app.environment.BILI_RTC_RUNTIME == "owned" and
      any(.services.app.volumes[]?; .type == "bind" and .target == "/opt/bili-rtc" and .read_only == true)
     ) | .services.app.environment.BILI_RTC_RUNTIME_SHA256 | strings | select(test("^[0-9a-f]{64}$"))
   else select(.services.app.environment.BILI_RTC_RUNTIME == null) | "incumbent" end' 2>/dev/null); then
  fail '后台 Compose 配置无效，或 HTTPS Origin 与 Actions 不一致。'
fi
if [[ $rtc_mode == owned ]]; then export BILI_RTC_RUNTIME_SHA256=$runtime_pin; fi
printf '后台构建 %s\n' "$RELEASE_SHA"
if ! "${compose[@]}" build app >/dev/null 2>&1 ||
   ! "${compose[@]}" pull --policy missing caddy >/dev/null 2>&1; then
  fail '后台镜像构建或拉取失败，现有容器仍在运行。'
fi
if [[ $rtc_mode == owned ]]; then
  if ! "${compose[@]}" run --rm --no-deps -T app node src/server.js --check-rtc-runtime >/dev/null 2>&1; then
    fail 'RTC 运行时预检未通过，现有容器仍在运行。'
  fi
  printf '%s\n' "$runtime_pin" >.ci-rtc
fi
printf '%s\n' '后台更新与 Compose 健康检查'
if ! "${compose[@]}" up -d --no-build --pull never --force-recreate --wait --wait-timeout 60 >/dev/null 2>&1; then
  fail 'Compose 启动或健康检查失败，请在后台主机检查服务。'
fi
printf 'Compose 健康检查通过 %s\n' "$RELEASE_SHA"
