#!/usr/bin/env bash
# R2 credentials arrive in the workflow environment. Keep them in this shell.
set +x
set -euo pipefail
r2_values=("${R2_ACCOUNT_ID:-}" "${R2_BUCKET:-}" "${R2_ACCESS_KEY_ID:-}" "${R2_SECRET_ACCESS_KEY:-}")
unset R2_ACCOUNT_ID R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
umask 077
export LC_ALL=C

fail() { printf '%s\n' "$1" >&2; exit 1; }

# Rechecking inside the production concurrency group covers queued runs and old retries.
[[ ${RELEASE_SHA:-} =~ ^[0-9a-f]{40}$ && $(git rev-parse HEAD) == "$RELEASE_SHA" ]] ||
  fail '发布提交与验证的 SHA 不一致。'
current_main() {
  local head result=0
  head=$(git ls-remote --exit-code origin refs/heads/main 2>/dev/null) || fail '无法核对远端 main。'
  if [[ ${head%%$'\t'*} == "$RELEASE_SHA" ]]; then return; fi
  # Fetch without moving HEAD. Keep releasing the exact SHA already verified.
  git fetch --quiet --no-tags origin refs/heads/main 2>/dev/null || fail '无法获取远端 main 以核对变更。'
  head=$(git rev-parse --verify FETCH_HEAD) || fail '无法核对已获取的 main。'
  node scripts/release-change.js intervening "$RELEASE_SHA" "$head" || result=$?
  if [[ $result == 1 ]]; then
    printf '跳过 %s，main 已变化。\n' "$RELEASE_SHA"
    exit 0
  fi
  [[ $result == 0 ]] || fail '无法核对 main 的变更。'
  printf 'main 只新增已核验的文档变更，继续发布 %s。\n' "$RELEASE_SHA"
}
current_main
printf '生产发布目标 %s\n' "$RELEASE_SHA"

for name in DEPLOY_SSH_HOST DEPLOY_SSH_USER DEPLOY_SSH_KEY DEPLOY_SSH_KNOWN_HOSTS \
    API_ORIGIN WEB_ORIGIN VERCEL_ORG_ID VERCEL_PROJECT_ID VERCEL_TOKEN; do
  [[ -n ${!name:-} ]] || fail "缺少生产发布配置 $name。"
done
port=${DEPLOY_SSH_PORT:-22}
[[ $port =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || fail 'SSH 端口无效。'
[[ $DEPLOY_SSH_HOST =~ ^[a-zA-Z0-9][a-zA-Z0-9.:-]*$ &&
   $DEPLOY_SSH_USER =~ ^[a-zA-Z_][a-zA-Z0-9_-]*$ ]] || fail 'SSH 地址或账号无效。'
[[ $VERCEL_ORG_ID =~ ^[a-zA-Z0-9_]+$ && $VERCEL_PROJECT_ID =~ ^prj_[a-zA-Z0-9]+$ ]] ||
  fail 'Vercel 项目标识无效。'
if ! node -e '
  const [api, web, media] = process.argv.slice(1).filter(Boolean).map(value => {
    const url = URL.parse(value);
    if (url?.protocol !== "https:" || url.origin !== value || !/^[a-z0-9.-]+$/.test(url.hostname)) {
      process.exit(1);
    }
    return url;
  });
  if (api.origin === web.origin || web.port ||
      (media && [api.origin, web.origin].includes(media.origin))) process.exit(1);
' "$API_ORIGIN" "$WEB_ORIGIN" "${MEDIA_ORIGIN:-}"; then
  fail 'HTTPS Origin 必须彼此不同，网页 Origin 使用标准 HTTPS 端口。'
fi
ci_r2=0
if [[ -n ${r2_values[0]}${r2_values[1]}${r2_values[2]}${r2_values[3]} ]]; then
  [[ -n ${MEDIA_ORIGIN:-} && -n ${r2_values[0]} && -n ${r2_values[1]} &&
     -n ${r2_values[2]} && -n ${r2_values[3]} ]] || fail 'CI 的 R2 后台配置必须完整。'
  [[ ${r2_values[0]} =~ ^[0-9a-f]{32}$ && ${r2_values[1]} =~ ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ &&
     ${r2_values[2]} =~ ^[A-Za-z0-9_+/=-]+$ &&
     ${r2_values[3]} =~ ^[A-Za-z0-9_+/=-]+$ ]] &&
    (( ${#r2_values[2]} <= 256 && ${#r2_values[3]} <= 256 )) || fail 'CI 的 R2 后台配置格式无效。'
  ci_r2=1
fi
web_host=${WEB_ORIGIN#https://}
rtc_mode=${RTC_RELEASE_MODE:-incumbent}
[[ $rtc_mode == incumbent || $rtc_mode == owned ]] || fail 'RTC 发布模式无效。'
rtc_web=0
if [[ ${RTC_WEB_SDK_FILE+x} ]]; then
  [[ $RTC_WEB_SDK_FILE == /* && -f $RTC_WEB_SDK_FILE && -r $RTC_WEB_SDK_FILE ]] ||
    fail 'RTC 网页发布需要已验证 SDK 的绝对路径。'
  rtc_web=1
elif [[ $rtc_mode == owned ]]; then
  fail 'RTC 后台发布需要同时构建已验证的 RTC 网页。'
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

printf '%s\n' "$DEPLOY_SSH_KEY" >"$work/key"
printf '%s\n' "$DEPLOY_SSH_KNOWN_HOSTS" >"$work/known_hosts"
unset DEPLOY_SSH_KEY DEPLOY_SSH_KNOWN_HOSTS
known_host=$DEPLOY_SSH_HOST
if [[ $port != 22 ]]; then known_host="[$DEPLOY_SSH_HOST]:$port"; fi
ssh-keygen -F "$known_host" -f "$work/known_hosts" >/dev/null 2>&1 ||
  fail 'SSH 主机密钥配置缺少该地址与端口的记录。'
ssh_command=(ssh -F /dev/null -p "$port" -i "$work/key"
  -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes
  -o "UserKnownHostsFile=$work/known_hosts" -o GlobalKnownHostsFile=/dev/null
  -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3
  "$DEPLOY_SSH_USER@$DEPLOY_SSH_HOST")

printf '%s\n' 'SSH 连接与主机身份检查'
if ! "${ssh_command[@]}" true </dev/null >/dev/null 2>"$work/ssh-error"; then
  if grep -Eqi 'host key verification failed|host identification has changed|no matching host key type' "$work/ssh-error"; then
    fail 'SSH 主机密钥校验失败。'
  elif grep -Eqi 'permission denied|invalid format|load key' "$work/ssh-error"; then
    fail 'SSH 专用密钥或账号认证失败。'
  fi
  fail 'SSH 不可达，请检查地址、端口及 runner 网络。'
fi
printf '%s\n' 'SSH 检查通过'

git archive --format=tar --output="$work/backend.tar" "$RELEASE_SHA" \
  Dockerfile .dockerignore compose.yaml compose.release.yaml compose.rtc.yaml Caddyfile package.json package-lock.json \
  src public native/opening/startup-profile.mjs scripts/deploy-backend.sh scripts/rtc-runtime-preflight.sh
mkdir -p "$work/web/.vercel"
git archive "$RELEASE_SHA" vercel.json package.json package-lock.json public scripts/build-web.js |
  tar -x -C "$work/web"
printf '{"orgId":"%s","projectId":"%s","settings":{"framework":null,"nodeVersion":"24.x","installCommand":"npm ci --omit=dev --no-audit --no-fund"}}\n' \
  "$VERCEL_ORG_ID" "$VERCEL_PROJECT_ID" >"$work/web/.vercel/project.json"
vercel_cli=(vercel --cwd "$work/web")
printf '网页构建 %s\n' "$RELEASE_SHA"
env -u VERCEL_TOKEN -u VERCEL_AUTOMATION_BYPASS_SECRET \
  "${vercel_cli[@]}" build --prod >/dev/null 2>&1 || fail 'Vercel 网页构建失败。'
index="$work/web/.vercel/output/static/index.html"
player_asset="$work/web/.vercel/output/static/xgplayer.js"
rtc_asset="$work/web/.vercel/output/static/AgoraRTC_N-production.js"
grep -Fq "name=\"watch-release\" content=\"$RELEASE_SHA\"" "$index" 2>/dev/null ||
  fail 'Vercel 产物缺少通过验证的提交标识。'
[[ -s $player_asset ]] || fail 'Vercel 产物缺少播放器脚本。'
rtc_page() {
  local pin
  pin=$(sha256sum "$rtc_asset") || return 1
  grep -Fq "name=\"watch-rtc-sdk\" content=\"${pin%% *}\"" "$1" &&
    grep -Fq "name=\"watch-api-origin\" content=\"$API_ORIGIN\"" "$1" &&
    awk '/<script src="\/AgoraRTC_N-production\.js"><\/script>/ { sdk = NR }
         /<script type="module" src="\/app\.js"><\/script>/ { app = NR }
         END { exit !(sdk && app && sdk < app) }' "$1"
}
if [[ $rtc_web == 1 ]]; then
  cmp -s "$RTC_WEB_SDK_FILE" "$rtc_asset" && rtc_page "$index" ||
    fail 'Vercel 产物缺少已验证的 RTC SDK。'
else
  [[ ! -e $rtc_asset ]] && ! grep -Fq 'name="watch-rtc-sdk"' "$index" ||
    fail '未选用 RTC SDK，网页产物却包含 RTC SDK。'
fi

media_origin_allowed() {
  local policy
  policy=$(grep -F '<meta http-equiv="Content-Security-Policy" content="' "$1") || return 1
  local prefix="media-src $API_ORIGIN $MEDIA_ORIGIN"
  [[ $policy == *"$prefix"\"* || $policy == *"$prefix blob:;"* ]]
}
if [[ -n ${MEDIA_ORIGIN:-} ]]; then
  media_origin_allowed "$index" || fail 'Vercel 产物未允许配置的 R2 媒体源。'
fi

curl_request() {
  curl --disable --silent --show-error --connect-timeout 10 --max-time 20 "$@" 2>/dev/null
}

vercel_team_query=''
if [[ $VERCEL_ORG_ID == team_* ]]; then vercel_team_query="?teamId=$VERCEL_ORG_ID"; fi

vercel_api() {
  local path=$1
  shift
  curl_request -H "Authorization: Bearer $VERCEL_TOKEN" "$@" \
    -o "$work/vercel-response" -w '%{http_code}' "https://api.vercel.com$path$vercel_team_query"
}

active_web() {
  local status
  status=$(vercel_api "/v4/aliases/$web_host") || return 1
  case "$status" in
    404) return 0 ;;
    200) jq -er --arg project "$VERCEL_PROJECT_ID" \
      'select(.projectId == $project) | .deploymentId | select(test("^dpl_[A-Za-z0-9]+$"))' \
      "$work/vercel-response" 2>/dev/null ;;
    *) return 1 ;;
  esac
}

room_routes=(/rooms/00000000-0000-4000-8000-000000000000 /invite/00000000-0000-4000-8000-000000000000)
rtc_scripts=(app.js player.js rtc-receiver.js xgplayer.js AgoraRTC_N-production.js)
web_get() {
  local target=$1 output=$2 status
  shift 2
  status=$(curl_request "$@" -D "$work/web-headers" -o "$output" -w '%{http_code}' "$target") &&
    [[ $status == 200 && -s $output ]]
}
web_script() {
  web_get "$@" &&
    tr -d '\r' <"$work/web-headers" |
    grep -Eiq '^content-type:[[:space:]]*(text|application)/(java|ecma)script([[:space:]]*;|[[:space:]]*$)'
}
check_web() {
  local origin=$1 path
  shift
  for path in / "${room_routes[@]}"; do
    web_get "$origin$path?release=$RELEASE_SHA" "$work/page" "$@" &&
      cmp -s "$index" "$work/page" || return 1
  done
  if [[ $rtc_web == 1 ]]; then
    for path in "${rtc_scripts[@]}"; do
      web_script "$origin/$path?release=$RELEASE_SHA" "$work/page" "$@" &&
        cmp -s "${index%/*}/$path" "$work/page" || return 1
    done
  else
    web_get "$origin/xgplayer.js?release=$RELEASE_SHA" "$work/page" "$@" && cmp -s "$player_asset" "$work/page"
  fi
}

capture_rtc_web() {
  local directory=$1 path
  mkdir -p "$directory" || return 1
  web_get "$WEB_ORIGIN/" "$directory/index.html" -H 'Cache-Control: no-cache' &&
    rtc_page "$directory/index.html" || return 1
  for path in "${room_routes[@]}"; do
    web_get "$WEB_ORIGIN$path" "$work/page" -H 'Cache-Control: no-cache' &&
      cmp -s "$directory/index.html" "$work/page" || return 1
  done
  for path in "${rtc_scripts[@]}"; do
    web_script "$WEB_ORIGIN/$path" "$directory/$path" -H 'Cache-Control: no-cache' || return 1
  done
  cmp -s "$rtc_asset" "$directory/AgoraRTC_N-production.js"
}

printf '%s\n' 'Vercel 正式域名配置检查与候选网页部署'
[[ $(vercel_api "/v9/projects/$VERCEL_PROJECT_ID/domains/$web_host") == 200 ]] &&
  jq -e '.verified == true and .redirect == null and .gitBranch == null' \
    "$work/vercel-response" >/dev/null 2>&1 || fail 'Vercel 正式域名未验证或未绑定到项目的生产环境。'
prior=$(active_web) || fail '无法读取上一个正式网页部署。'
if [[ $rtc_mode == owned ]]; then
  [[ -n $prior ]] && capture_rtc_web "$work/rtc-prior" || fail '请先发布支持 RTC SDK 的网页作为回退版本。'
fi
if [[ $ci_r2 == 1 ]]; then
  # A failed promotion restores this page while the new backend remains active.
  [[ -n $prior && $(curl_request -H 'Cache-Control: no-cache' -o "$work/prior-page" \
    -w '%{http_code}' "$WEB_ORIGIN/") == 200 ]] &&
    media_origin_allowed "$work/prior-page" ||
    fail '正式网页尚未允许 R2 媒体源。请先只配置 MEDIA_ORIGIN 并发布网页。'
fi
staged=$("${vercel_cli[@]}" deploy --prebuilt --prod --skip-domain --yes --token "$VERCEL_TOKEN" 2>/dev/null) ||
  fail 'Vercel 候选网页部署失败，正式域名保持原版本。'
[[ $staged =~ ^https://[a-zA-Z0-9-]+\.vercel\.app$ ]] || fail 'Vercel 候选网页地址无效。'
stage_headers=(-H 'Accept: text/html')
if [[ -n ${VERCEL_AUTOMATION_BYPASS_SECRET:-} ]]; then
  stage_headers+=(-H "x-vercel-protection-bypass: $VERCEL_AUTOMATION_BYPASS_SECRET")
fi
check_web "$staged" "${stage_headers[@]}" || fail '候选网页 HTTPS 或深链接检查失败。'
printf '候选网页 HTTPS 与深链接检查通过 %s\n' "$RELEASE_SHA"
[[ $(vercel_api "/v13/deployments/${staged#https://}") == 200 ]] ||
  fail '无法查询候选网页部署。'
staged_id=$(jq -er --arg project "$VERCEL_PROJECT_ID" \
  'select(.projectId == $project and .target == "production" and .readyState == "READY")
   | .id | select(test("^dpl_[A-Za-z0-9]+$"))' "$work/vercel-response" 2>/dev/null) ||
  fail '候选网页不属于配置的项目或未就绪。'

current_main
if [[ ( $ci_r2 == 1 || $rtc_mode == owned ) && $(active_web) != "$prior" ]]; then
  fail '正式网页部署已变化，未启用新的后台配置。'
fi
remote_command='set +x
  set -eu
  umask 077
  root="$HOME/.local/share/bili-watch-party-deploy"
  private_dir() {
    [[ -d $1 && ! -L $1 && -O $1 &&
       $(stat -c "%a" "$1" 2>/dev/null || stat -f "%Lp" "$1" 2>/dev/null) == 700 ]]
  }
  IFS= read -r ci_r2
  case "$ci_r2" in
    0) ;;
    1)
      unset r2_media_origin r2_account r2_bucket r2_access r2_secret
      IFS= read -r r2_media_origin
      IFS= read -r r2_account
      IFS= read -r r2_bucket
      IFS= read -r r2_access
      IFS= read -r r2_secret
      ;;
    *) exit 1 ;;
  esac
  if [[ $ci_r2 == 1 ]]; then
    mkdir -p "$root"
    private_dir "$root" || { echo "后台发布根目录须由部署账号拥有且权限为 0700。"; exit 1; }
    mkdir -p "$root/releases" "$root/r2-config"
    private_dir "$root/releases" || { echo "后台源码目录须由部署账号拥有且权限为 0700。"; exit 1; }
    private_dir "$root/r2-config" || { echo "后台 R2 配置目录须由部署账号拥有且权限为 0700。"; exit 1; }
    [[ ! -L $root/deploy.lock && ( ! -e $root/deploy.lock || ( -f $root/deploy.lock && -O $root/deploy.lock ) ) ]] ||
      { echo "后台发布锁文件无效。"; exit 1; }
  else
    mkdir -p "$root/releases"
  fi
  exec 9>"$root/deploy.lock"
  flock -w 120 9 || { echo "后台发布锁超时。"; exit 1; }
  dir=$(mktemp -d "$root/releases/$1.XXXXXXXX")
  # Keep tracked source readable by the image user inside the private host directory.
  tar -xpf - -C "$dir"
  r2_file=
  if [[ $ci_r2 == 1 ]]; then
    r2_file="$root/r2-config/${dir##*/}.env"
    (set -o noclobber; printf "%s\n" "MEDIA_ORIGIN=$r2_media_origin" "R2_ACCOUNT_ID=$r2_account" \
      "R2_BUCKET=$r2_bucket" "R2_ACCESS_KEY_ID=$r2_access" "R2_SECRET_ACCESS_KEY=$r2_secret" >"$r2_file")
    : >"$dir/.ci-r2"
    unset r2_media_origin r2_account r2_bucket r2_access r2_secret
  fi
  bash "$dir/scripts/deploy-backend.sh" "$dir" "$1" "$2" "$3" "$r2_file" "$4"'
{
  printf '%s\n' "$ci_r2"
  if [[ $ci_r2 == 1 ]]; then
    printf '%s\n' "$MEDIA_ORIGIN" "${r2_values[@]}"
  fi
  cat "$work/backend.tar"
} | "${ssh_command[@]}" "bash -c '$remote_command' bash $RELEASE_SHA $API_ORIGIN $WEB_ORIGIN $rtc_mode" \
  2>"$work/ssh-error" || fail '后台部署失败，正式网页未切换。'

check_backend() {
  local status
  status=$(curl_request -H "Origin: $WEB_ORIGIN" -D "$work/headers" -o "$work/backend" \
    -w '%{http_code}' "$API_ORIGIN/api/release") && [[ $status == 200 ]] &&
    jq -e --arg sha "$RELEASE_SHA" --arg rtc "$rtc_mode" \
      '.sha == $sha and (if $rtc == "owned" then .delivery == "rtc" else .delivery == null end)' \
      "$work/backend" >/dev/null 2>&1 &&
    tr -d '\r' <"$work/headers" | grep -Fxi "Access-Control-Allow-Origin: $WEB_ORIGIN" >/dev/null &&
    tr -d '\r' <"$work/headers" | grep -Fxi 'Access-Control-Allow-Credentials: true' >/dev/null &&
    [[ $(curl_request -H "Origin: $WEB_ORIGIN" -o /dev/null -w '%{http_code}' "$API_ORIGIN/api/session") == 401 ]]
}

retry_check() {
  local attempts=$1 attempt
  shift
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    if "$@"; then return 0; fi
    if (( attempt < attempts )); then sleep 5; fi
  done
  return 1
}

printf '%s\n' '后台正式 HTTPS 检查'
retry_check 6 check_backend || fail '后台 HTTPS、版本或跨源检查失败，正式网页未切换。'
printf '后台正式 HTTPS 检查通过 %s\n' "$RELEASE_SHA"
current_main

promote() {
  local status code
  status=$(vercel_api "/v10/projects/$VERCEL_PROJECT_ID/promote/$1" \
    -H 'Content-Type: application/json' --data '{}') || return 1
  if [[ $status =~ ^2[0-9]{2}$ ]]; then return 0; fi
  code=$(jq -r '.error.code | strings | select(test("^[a-z_]{1,48}$"))' \
    "$work/vercel-response" 2>/dev/null) || code=''
  printf 'Vercel 切换请求失败，HTTP %s%s。\n' "$status" "${code:+ ($code)}" >&2
  return 1
}

check_promoted_web() {
  [[ $(active_web) == "$staged_id" ]] && check_web "$WEB_ORIGIN"
}

check_previous_web() {
  [[ $(active_web) == "$prior" ]] || return 1
  if [[ $rtc_mode == owned ]]; then
    capture_rtc_web "$work/rtc-restored" || return 1
    local path
    for path in index.html "${rtc_scripts[@]}"; do
      cmp -s "$work/rtc-prior/$path" "$work/rtc-restored/$path" || return 1
    done
  else
    [[ $(curl_request -o /dev/null -w '%{http_code}' "$WEB_ORIGIN/") == 200 ]]
  fi
}

printf '%s\n' '切换 Vercel 正式网页并检查 HTTPS'
if ! promote "$staged_id" || ! retry_check 12 check_promoted_web; then
  if [[ -n $prior ]]; then
    promote "$prior" || true
    if retry_check 12 check_previous_web; then
      fail 'Vercel 切换或正式 HTTPS 检查失败，上一个正式网页部署已恢复。后台保留通过检查的版本。'
    fi
    fail 'Vercel 切换或正式 HTTPS 检查失败，自动恢复未确认，请按发布文档检查域名。'
  fi
  fail '首次 Vercel 切换或正式 HTTPS 检查失败，请按发布文档检查域名后重试。'
fi
retry_check 6 check_backend || fail '网页 HTTPS 已通过，后台复查失败，请按发布文档恢复。'
printf '发布通过，后台 %s，网页 %s。\n' "$RELEASE_SHA" "$RELEASE_SHA"
