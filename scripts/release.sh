#!/usr/bin/env bash
# Keep workflow credentials in the shell until the authenticated SSH transfer.
set +x
set -euo pipefail
r2_values=("${R2_ACCOUNT_ID:-}" "${R2_BUCKET:-}" "${R2_ACCESS_KEY_ID:-}" "${R2_SECRET_ACCESS_KEY:-}")
unset R2_ACCOUNT_ID R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
unset rtc_app rtc_certificate rtc_approval
rtc_approval=${BILI_RTC_RELEASE_APPROVAL_SHA256:-}
unset BILI_RTC_RELEASE_APPROVAL_SHA256
rtc_owner_pull=${RTC_REUSE_GHCR_PUBLISH_TOKEN:-false}
rtc_pull_preflight=false
rtc_cache_only=false
rtc_cached_loader=false
rtc_cached_loader_mode=diagnose
stage_only=false
case ${1:-} in
  '') ;;
  --stage-web)
    [[ $# == 1 && $rtc_owner_pull == false && -z $rtc_approval ]] || exit 2
    stage_only=true
    unset DEPLOY_SSH_KEY DEPLOY_SSH_KNOWN_HOSTS
    exec 3>&1 1>&2  # Only the verified deployment ID is returned on original stdout.
    ;;
  --pull-preflight) rtc_pull_preflight=true ;;
  --pull-cache-observation) rtc_pull_preflight=true; rtc_cache_only=true ;;
  --cached-loader-preflight) rtc_pull_preflight=true; rtc_cache_only=true; rtc_cached_loader=true ;;
  --cached-loader-first-start)
    rtc_pull_preflight=true; rtc_cache_only=true; rtc_cached_loader=true; rtc_cached_loader_mode=first-start ;;
  *) exit 2 ;;
esac
export -n GHCR_PULL_USERNAME GHCR_PULL_TOKEN GHCR_OWNER_PULL_TOKEN
if [[ $rtc_owner_pull == true && $rtc_cache_only == false ]]; then
  GHCR_PULL_USERNAME=plutoless
  GHCR_PULL_TOKEN=${GHCR_OWNER_PULL_TOKEN:-}
fi
unset GHCR_OWNER_PULL_TOKEN
if [[ $rtc_cache_only == true ]]; then unset GHCR_PULL_USERNAME GHCR_PULL_TOKEN; fi
if [[ -n $rtc_approval ]]; then
  rtc_app=${AGORA_APP_ID:-}
  rtc_certificate=${AGORA_APP_CERTIFICATE:-}
elif [[ $stage_only == true ]]; then
  unset GHCR_PULL_USERNAME GHCR_PULL_TOKEN
fi
unset AGORA_APP_ID AGORA_APP_CERTIFICATE
umask 077
export LC_ALL=C

last_backend=unconfirmed
last_web=unconfirmed
fail() {
  printf '%s\n' "$1" >&2
  if [[ ${RELEASE_SHA:-} =~ ^[0-9a-f]{40}$ ]]; then
    printf 'Target %s; last verified revisions: backend %s, web %s.\n' "$RELEASE_SHA" "$last_backend" "$last_web" >&2
  fi
  exit 1
}

# Rechecking inside the production concurrency group covers queued runs and old retries.
checkout_sha=$(git rev-parse HEAD)
[[ ${RELEASE_SHA:-} =~ ^[0-9a-f]{40}$ ]] ||
  fail '发布提交与验证的 SHA 不一致。'
if [[ $rtc_owner_pull == true ]]; then
  [[ ( $rtc_cache_only == true || ${GHCR_PULL_TOKEN:-} =~ ^ghp_[A-Za-z0-9]{1,100}$ ) &&
     ${GITHUB_EVENT_NAME:-} == workflow_dispatch && ${GITHUB_REF:-} == refs/heads/main &&
     ${GITHUB_REPOSITORY:-} == plutoless/bili-watch-party && ${GITHUB_ACTOR:-} == plutoless &&
     ${GITHUB_TRIGGERING_ACTOR:-} == plutoless && ${GITHUB_SHA:-} == "$checkout_sha" ]] ||
    fail 'Item 116 owner pull is unavailable for this dispatch.'
  if [[ $rtc_pull_preflight == true ]]; then
    [[ -z $rtc_approval && ${RTC_APPROVAL_CONFIGURED:-} == false && ${GITHUB_RUN_ATTEMPT:-} == 1 &&
       ( ( $rtc_cache_only == false && $RELEASE_SHA == 1ca1d5d51b844999d0be62986e5b000e7071e46c ) ||
         ( $rtc_cache_only == true && $RELEASE_SHA == c4ff7814f81980a7d24726d079626f07addb9b5f ) ) ]] ||
      fail 'Item 116 preflight requires the first attempt, the pinned release and no activation approval.'
  else
    [[ -n $rtc_approval && $RELEASE_SHA == 1ca1d5d51b844999d0be62986e5b000e7071e46c ]] ||
      fail 'Item 116 owner pull is unavailable for this dispatch.'
  fi
  # Archive the qualified image's original source. Later readiness files may
  # differ only by the exact reviewed transport and runbook blobs.
  rtc_readiness_paths=(
    .github/workflows/production-metadata.yml
    .github/workflows/qualify-production-rtc.yml
    docs/production-release.md
    scripts/production-rollback-remote.sh
    scripts/read-production-metadata.sh
    scripts/read-production-rollback.py
    scripts/rtc_trial_receipt.py
  )
  if ! git diff --quiet --no-ext-diff --no-textconv "$RELEASE_SHA" "$checkout_sha" -- "${rtc_readiness_paths[@]}"; then
    rtc_readiness=$(git ls-tree "$checkout_sha" -- "${rtc_readiness_paths[@]}") &&
      [[ $rtc_readiness == "$(printf '100644 blob %s\t%s\n' \
        642c153b78495cac0e37036b926dba926bc4dd56 .github/workflows/production-metadata.yml \
        f073b4e2e319a1ae110517d95f3e1dbed7f66bae .github/workflows/qualify-production-rtc.yml \
        7df20b52a8146170a16fbc395cdc92b4b542f3f4 docs/production-release.md \
        6f0a9359935df32fa3f0c4cc797b4eeaef320a11 scripts/production-rollback-remote.sh \
        5657d757d463fe51ebcc1036dd326857d49335ca scripts/read-production-metadata.sh \
        c7d1a7f6568c29120a42dfdcfde4ef44ace5e556 scripts/read-production-rollback.py \
        aa470d6fb8de09547f8fa374f97934e70dc517ac scripts/rtc_trial_receipt.py)" ]] ||
      fail 'Item 116 readiness transport is not the reviewed version.'
  fi
  git merge-base --is-ancestor "$RELEASE_SHA" "$checkout_sha" &&
    git diff --quiet --no-ext-diff --no-textconv "$RELEASE_SHA" "$checkout_sha" -- \
      ':(exclude).github/workflows/release.yml' ':(exclude)scripts/release.sh' \
      ':(exclude)scripts/deploy-rtc-gate.sh' \
      ':(exclude).github/workflows/production-metadata.yml' \
      ':(exclude).github/workflows/qualify-production-rtc.yml' ':(exclude)docs/production-release.md' \
      ':(exclude)scripts/production-rollback-remote.sh' ':(exclude)scripts/read-production-metadata.sh' \
      ':(exclude)scripts/read-production-rollback.py' ':(exclude)scripts/rtc_trial_receipt.py' ||
    fail 'Item 116 source differs from the qualified release outside transport files.'
else
  [[ $rtc_owner_pull == false && $rtc_pull_preflight == false && $checkout_sha == "$RELEASE_SHA" ]] ||
    fail '发布提交与验证的 SHA 不一致。'
fi
current_main() {
  local head result=0
  head=$(git ls-remote --exit-code origin refs/heads/main 2>/dev/null) || fail '无法核对远端 main。'
  if [[ $stage_only == true ]]; then
    [[ ${head%%$'\t'*} == "$RELEASE_SHA" && $checkout_sha == "$RELEASE_SHA" ]] || fail 'Staging requires exact current main.'
    return
  fi
  if [[ $rtc_owner_pull == true ]]; then
    [[ ${head%%$'\t'*} == "$checkout_sha" ]] || fail 'Item 116 transport is no longer current main.'
    return
  fi
  if [[ ${head%%$'\t'*} == "$RELEASE_SHA" ]]; then return; fi
  # Fetch without moving HEAD. Keep releasing the exact SHA already verified.
  git fetch --quiet --no-tags origin refs/heads/main 2>/dev/null || fail '无法获取远端 main 以核对变更。'
  head=$(git rev-parse --verify FETCH_HEAD) || fail '无法核对已获取的 main。'
  node scripts/release-change.js intervening "$RELEASE_SHA" "$head" || result=$?
  if [[ $result == 1 ]]; then
    [[ $last_backend == unconfirmed ]] || fail 'Main changed after backend verification; web promotion stopped.'
    printf '跳过 %s，main 已变化。\n' "$RELEASE_SHA"
    exit 0
  fi
  [[ $result == 0 ]] || fail '无法核对 main 的变更。'
  printf 'main 只新增已核验的文档变更，继续发布 %s。\n' "$RELEASE_SHA"
}
check_ssh_settings() {
  for name in DEPLOY_SSH_HOST DEPLOY_SSH_USER DEPLOY_SSH_KEY DEPLOY_SSH_KNOWN_HOSTS; do
    [[ -n ${!name:-} ]] || fail "缺少生产发布配置 $name。"
  done
  port=${DEPLOY_SSH_PORT:-22}
  [[ $port =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || fail 'SSH 端口无效。'
  [[ $DEPLOY_SSH_HOST =~ ^[a-zA-Z0-9][a-zA-Z0-9.:-]*$ &&
     $DEPLOY_SSH_USER =~ ^[a-zA-Z_][a-zA-Z0-9_-]*$ ]] || fail 'SSH 地址或账号无效。'
}

prepare_ssh() {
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
}

curl_request() {
  curl --disable --silent --show-error --connect-timeout 10 --max-time 20 "$@" 2>/dev/null
}

validate_ghcr_reader() (
  [[ ${GHCR_PULL_USERNAME:-} =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}$ &&
     ${GHCR_PULL_TOKEN:-} =~ ^ghp_[A-Za-z0-9]{1,100}$ ]] || return 1
  local headers="$work/ghcr-reader-headers" account="$work/ghcr-reader-account" http
  trap 'rm -f -- "$headers" "$account" 2>/dev/null' EXIT
  http=$(printf 'header = "Authorization: Bearer %s"\n' "$GHCR_PULL_TOKEN" |
    curl_request --config - --proto '=https' --fail --dump-header "$headers" --output "$account" \
      --write-out '%{http_code}' https://api.github.com/user) &&
    [[ $http == 200 ]] &&
    jq -es --arg login "$GHCR_PULL_USERNAME" 'length == 1 and (.[0].login == $login)' "$account" >/dev/null 2>&1 &&
    awk -v owner_pull="$rtc_owner_pull" 'tolower($0) ~ /^x-oauth-scopes:/ {
      count++
      sub(/^[^:]+:[[:space:]]*/, "")
      sub(/[[:space:]]+$/, "")
      scope = $0
    }
    END {
      if (owner_pull == "true") {
        exit !(count == 1 && scope ~ /^(repo,[[:space:]]*write:packages|write:packages,[[:space:]]*repo)$/)
      }
      exit !(count == 1 && scope == "read:packages")
    }' "$headers" >/dev/null 2>&1
)

# Used only with the exact pinned deploy-rtc-gate.sh in the placement probe.
placement_pull_failure() {
  case "$1" in
    'Private GHCR reader credential is unavailable.') exit 40 ;;
    'Private GHCR login failed.') exit 41 ;;
    'Cannot create private GHCR pull configuration.'|'Private GHCR pull configuration is unavailable.') exit 42 ;;
    'Approved RTC image pull failed.') exit 43 ;;
    'Pulled RTC image does not match the approved digest, image ID or Linux AMD64 platform.') exit 44 ;;
    *) exit 1 ;;
  esac
}

# Cache-only selector reads just the configured marker from the selected App.
configured_release_marker() {
  local marker
  marker=$(docker container inspect --format \
    '{{range .Config.Env}}{{if eq (index (split . "=") 0) "RELEASE_SHA"}}{{println (json .)}}{{end}}{{end}}' "$app") ||
    return 1
  [[ $marker == "\"RELEASE_SHA=$RELEASE_SHA\"" ]] || return 1
  printf '%s\n' "$RELEASE_SHA"
}

# Amend only the exact pinned rollback prefix in cache-only mode.
cache_rollback_selectors() {
  local selectors=$1 lock_line=$'\nflock -sn 9\n'
  local marker_line=$'\n''marker() { docker exec "$app" /usr/bin/printenv RELEASE_SHA; }'$'\n'
  # Running App and Caddy inspection already binds both retained image IDs.
  local retained_image_lines=$'
[[ $(docker image inspect --format \'{{.Id}}\' "$app_image") == "$app_image" &&
   $(docker image inspect --format \'{{.Id}}\' "$caddy_image") == "$caddy_image" ]]
'
  [[ $selectors == *"$lock_line"* && $selectors == *"$marker_line"* &&
     $selectors == *"$retained_image_lines"* ]] || return 1
  selectors=${selectors/"$retained_image_lines"/$'\n'}
  selectors=${selectors/"$lock_line"/"$lock_line"$'cache_daemon=$(docker info --format "{{.ID}}")\n[[ -n $cache_daemon ]]\n'}
  selectors=${selectors/"$marker_line"/$'\nmarker() { configured_release_marker; }\n'}
  declare -f configured_release_marker && printf '%s\n' "$selectors"
}

inspect_placed_image() {
  local image_format
  printf -v image_format '[{{json .Os}},{{json .Architecture}},{{json .Id}},
    {{ $match := false }}{{ range .RepoDigests }}{{ if eq . "%s" }}{{ $match = true }}{{ end }}{{ end }}
    {{ json $match }}]' "$1"
  docker image inspect --format "$image_format" "$1"
}

# Sent as code over pinned SSH. Its only inputs are the fixed publication pins.
observe_placed_candidate() {
  local daemon platform resolved links present status observation engine_info version store
  daemon=$(docker info --format '{{.ID}}') && [[ $daemon == "$cache_daemon" ]] || return 1
  platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}') &&
    [[ $platform == linux/amd64 ]] || return 1
  if resolved=$(inspect_placed_image "$5"); then
    observation=$(printf '%s\n' "$resolved" | jq -ers --arg config "$6" --arg manifest "${5##*@}" '
      select(length == 1 and (.[0] | type == "array" and length == 4)) | .[0] |
      [
        (if .[0:2] == ["linux","amd64"] then "linux/amd64"
         elif .[0:2] == ["linux","arm64"] then "linux/arm64"
         elif all(.[0:2][]; type == "string" and length > 0) then "other" else "unknown" end),
        (.[2] | if . == $config then "config" elif . == $manifest then "manifest"
         elif type == "string" and test("\\Asha256:[0-9a-f]{64}\\z") then "other" else "unknown" end),
        (.[3] | if . == true then "match" elif . == false then "absent" else "unknown" end)
      ] | join(":")
    ') || return 1
    if [[ $observation != linux/amd64:config:* ]]; then
      # Keep a digest-class mismatch diagnostic separate from the exact-cache verdict.
      engine_info=$(docker info --format \
        '{{.ID}} {{.ServerVersion}} {{range .DriverStatus}}{{if and (eq (index . 0) "driver-type") (eq (index . 1) "io.containerd.snapshotter.v1")}}containerd{{end}}{{end}}') ||
        return 1
      IFS=' ' read -r daemon version store <<<"$engine_info"
      [[ $daemon == "$cache_daemon" ]] || return 1
      if [[ $version =~ ^([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3})([^0-9]|$) ]]; then
        version=${BASH_REMATCH[1]}
      else
        version=unknown
      fi
      case "$store" in
        containerd) ;;
        '') store=not-reported ;;
        *) store=unknown ;;
      esac
      printf 'rtc-cache-identity-v1:%s:%s:%s:%s\n' "$platform" "$observation" "$store" "$version"
      return
    else
      links=$(docker image inspect --format '{{json .RepoDigests}}' "$6") || return 1
      if printf '%s\n' "$links" | jq -es --arg ref "$5" \
        'length == 1 and (.[0] | type == "array" and index($ref) != null)' >/dev/null; then
        status=exact-image-cached
      else
        status=digest-unverified
      fi
    fi
  else
    present=$(docker image ls --all --no-trunc --format '{{.ID}}' |
      awk -v id="$6" '$0 == id { found = 1 } END { print found ? "yes" : "no" }') || return 1
    if [[ $present == yes ]]; then status=digest-unverified; else status=image-id-absent; fi
  fi
  daemon=$(docker info --format '{{.ID}}') && [[ $daemon == "$cache_daemon" ]] || return 1
  printf 'rtc-cache-observation-v1:%s\n' "$status"
}

cached_loader_diagnostic() {
  # Sent as static source. Replay only after the official uninstrumented command fails.
  printf '%s\n' 'import { createHash } from "node:crypto";
import { writeSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const loader = new URL("rtc-runtime.js", pathToFileURL(process.argv[1])).href;
const digest = "8a8305454cf3684dbb9c7109cb8c242c67969bd720d7086589f9880966add74e";
const collapsed = "Owned RTC runtime is unavailable or does not match the approved bundle";
const names = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError"]);
const codes = new Set(["EACCES", "EPERM", "EROFS", "ENOSPC", "ENOENT", "EIO",
  "ERR_DLOPEN_FAILED", "ERR_MODULE_NOT_FOUND", "ETIMEDOUT"]);
const reportCause = "rtc-cached-loader-cause-v1";
const phases = [
  ["    snapshot = await mkdtemp", "scratch-create"],
  ["      const { file, stat } = await openApproved", "bundle-member"],
  ["        await pipeline(", "scratch-copy"],
  ["      if (await digest(path)", "snapshot-digest"],
  ["      await chmod(path", "snapshot-mode"],
  ["    await access(artifacts.reader", "snapshot-mode"],
  ["    const { sample, clockNow, domain }", "clock-load"],
  ["    const { verifyRuntime", "profile-import"],
  ["    if (typeof prepareProfile", "profile-verify"],
];
const summary = (error, phase) => {
  const name = names.has(error?.name) ? error.name : "other";
  const code = codes.has(error?.code) ? error.code : (error?.code === undefined ? "none" : "other");
  return [phase, name, code];
};
let hookUnverified = false;
let originalCause;
let finalCause;
process.once(reportCause, (error, phase) => { originalCause = summary(error, phase); });
process.once("uncaughtExceptionMonitor", error => {
  if (hookUnverified) {
    finalCause = summary(error, "hook-unverified");
  } else if (error?.message === collapsed) {
    finalCause = originalCause ?? summary(error, "bundle-unclassified");
  } else if (error?.message === "Owned RTC runtime lacks approved playback receipts") {
    finalCause = summary(error, "playback-receipt");
  } else {
    finalCause = summary(error, "startup-or-check");
  }
});
process.once("exit", status => {
  const result = status === 0 ? ["replay-passed", "none", "none"] :
    finalCause ?? ["node-unclassified", "none", "none"];
  const receipt = result[0] === "profile-verify" && profileFailure ?
    "rtc-probe-profile-v1:" + profileFailure.join(":") : "rtc-probe-node-v1:" + result.join(":");
  try { writeSync(3, receipt + "\n"); } catch {}
});

const profileDigest = "ca587806ff003fff128662428d0f40e74b8e7675ae2580bd28bf9a80984b1e68";
const profileSourceEvent = "rtc-cached-profile-source-v1";
const profileFailureEvent = "rtc-cached-profile-failure-v1";
let profileUrl, profileFailure;
process.once(profileSourceEvent, url => { profileUrl = url; });
process.once(profileFailureEvent, (...detail) => { profileFailure = detail; });

function instrumentProfile(replace) {
  const helpers = `
const rtcProfileMembers = new Map([
  ["publisher", "publisher"], ["reader", "reader"], ["clock-binding.node", "clock"],
  ["libagora_rtc_sdk.so", "agora-sdk"], ["libagora-fdkaac.so", "fdkaac"],
  ["libagora-ffmpeg.so", "agora-ffmpeg"], ["libagora-soundtouch.so", "soundtouch"], ["libaosl.so", "aosl"],
  ["libavformat.so.59", "avformat"], ["libavcodec.so.59", "avcodec"],
  ["libavutil.so.57", "avutil"], ["libswresample.so.4", "swresample"],
]);
function rtcProfileNote(reason, command = "none", member = "none", dependency = "none") {
  process.emit("rtc-cached-profile-failure-v1", reason, command, member, dependency);
}
function rtcProfileReject(reason, rejected, command, member, dependency) {
  if (rejected) rtcProfileNote(reason, command, member, dependency);
  return rejected;
}
function rtcProfileRead(reason, operation) {
  try { return operation(); } catch (error) {
    rtcProfileNote(reason);
    throw error;
  }
}
function rtcProfileSpawn(spawn, file, args, options) {
  const command = file === "/usr/bin/getconf" ? "getconf" :
    file === "/usr/bin/ffmpeg" ? "ffmpeg" : file === "/usr/bin/ffprobe" ? "ffprobe" : "linker";
  const member = command === "linker" ? rtcProfileMembers.get(basename(args[3])) ?? "none" : "none";
  let result;
  try { result = spawn(file, args, options); } catch (error) {
    rtcProfileNote("spawn-exception", command, member);
    throw error;
  }
  if (result.error) {
    const reason = result.error.code === "ETIMEDOUT" ? "timeout" :
      result.error.code === "ENOBUFS" ? "output-limit" : "spawn-error";
    rtcProfileNote(reason, command, member);
  } else if (result.status !== 0) {
    rtcProfileNote(result.signal ? "child-signal" : "child-exit", command, member);
  } else if (result.stderr !== "") {
    rtcProfileNote("child-stderr", command, member);
  }
  return result;
}
`;
  replace("function run(file", helpers + "\nfunction run(file");
  replace("spawnSync(file, args,", "rtcProfileSpawn(spawnSync, file, args,");
  const checks = [
    ["process.platform !== \x27linux\x27", "platform"],
    ["process.arch !== \x27x64\x27", "arch"],
    ["process.version !== \x27v24.23.0\x27", "node-version"],
    ["process.versions.modules !== \x27137\x27", "node-modules"],
    ["process.versions.napi !== \x2710\x27", "node-napi"],
    ["process.getuid() !== 1000", "uid"],
    ["target.abi !== abi", "target-abi"],
    ["sha(bytes) !== profileId", "contract-digest"],
    ["!readFileSync(artifacts.publisher).includes(bytes)", "embedded-profile"],
    ["sha(readFileSync(artifacts.reader)) !== approved.readerSha256", "reader-digest"],
    ["run(\x27/usr/bin/getconf\x27, [\x27GNU_LIBC_VERSION\x27]).trim() !== \x27glibc 2.36\x27", "libc-version"],
    ["!/^ffmpeg version 5\\.1\\.9-0\\+deb12u1\\b/m.test(run(\x27/usr/bin/ffmpeg\x27, [\x27-version\x27]))", "ffmpeg-version"],
    ["!/^ffprobe version 5\\.1\\.9-0\\+deb12u1\\b/m.test(run(\x27/usr/bin/ffprobe\x27, [\x27-version\x27]))", "ffprobe-version"],
  ];
  for (const [predicate, reason] of checks) {
    replace(predicate, "rtcProfileReject(" + JSON.stringify(reason) + ", " + predicate + ")");
  }
  replace("approved.version !== 1 ||", "rtcProfileReject(\"contract-fields\", approved.version !== 1 ||");
  replace("profile.audioSampleRate !== 48000) refuse();", "profile.audioSampleRate !== 48000)) refuse();");
  for (const [expression, reason] of [
    ["readFileSync(artifacts[\x27raw-profile.json\x27])", "contract-read"],
    ["JSON.parse(bytes)", "contract-json"],
    ["readFileSync(artifacts.publisher)", "publisher-read"],
    ["readFileSync(artifacts.reader)", "reader-read"],
  ]) {
    replace(expression, "rtcProfileRead(" + JSON.stringify(reason) + ", () => " + expression + ")");
  }
  const vendorLink = "links.has(name) && links.get(name) !== artifacts[name]";
  replace(vendorLink, "rtcProfileReject(\"vendor-link\", " + vendorLink +
    ", \"linker\", rtcProfileMembers.get(entry), rtcProfileMembers.get(name))");
  const publisherLink = "links.get(\x27libagora_rtc_sdk.so\x27) !== artifacts[\x27libagora_rtc_sdk.so\x27]";
  replace(publisherLink, "rtcProfileReject(\"publisher-link\", " + publisherLink +
    ", \"linker\", \"publisher\", \"agora-sdk\")");
  const readerLink = "basename(links.get(name) ?? \x27\x27) === name";
  replace(readerLink, "!rtcProfileReject(\"reader-link\", !(" + readerLink +
    "), \"linker\", \"reader\", rtcProfileMembers.get(name))");
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (specifier === profileUrl) profileUrl = result.url;
    return result;
  },
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url !== loader && url !== profileUrl) return result;
    hookUnverified = true;
    let source = Buffer.from(result.source).toString("utf8");
    const actualDigest = createHash("sha256").update(source).digest("hex");
    if (url === profileUrl && actualDigest !== profileDigest) {
      hookUnverified = false;
      return result;
    }
    if (url === loader && actualDigest !== digest) {
      throw new Error("Unexpected diagnostic loader source");
    }
    const replace = (before, after) => {
      if (source.split(before).length !== 2) throw new Error("Unexpected diagnostic boundary");
      source = source.replace(before, after);
    };
    if (url === profileUrl) {
      instrumentProfile(replace);
      hookUnverified = false;
      return { ...result, source };
    }
    const profilePath = "pathToFileURL(artifacts[\x27profile.mjs\x27]).href";
    replace("await import(" + profilePath + ")",
      "await import(((url) => { process.emit(" + JSON.stringify(profileSourceEvent) +
      ", url); return url; })(" + profilePath + "))");
    replace("  let snapshot, closing;", "  let snapshot, closing, phase = \"bundle-metadata\";");
    for (const [statement, phase] of phases) {
      replace(statement, statement.match(/^ +/)[0] + "phase = " + JSON.stringify(phase) + ";\n" + statement);
    }
    const clock = "loadClock(artifacts[\x27clock-binding.node\x27])";
    replace("verifiedOpeningClock(" + clock + ".sample)",
      "verifiedOpeningClock((() => { const binding = " + clock +
      "; phase = \"clock-sample\"; return binding.sample; })())");
    replace("  } catch {\n    await close().catch", "  } catch (error) {\n    process.emit(" +
      JSON.stringify(reportCause) + ", error, phase);\n    await close().catch");
    hookUnverified = false;
    return { ...result, source };
  },
});'
}

cached_loader_detail() {
  if [[ $1 == rtc-probe-profile-v1:* ]]; then
    local members="publisher|reader|clock|agora-sdk|fdkaac|agora-ffmpeg|soundtouch|aosl"
    local checks="platform|arch|node-version|node-modules|node-napi|uid|target-abi|contract-read|contract-json|contract-digest|contract-fields|publisher-read|embedded-profile|reader-read|reader-digest|libc-version|ffmpeg-version|ffprobe-version"
    local child="spawn-exception|timeout|output-limit|spawn-error|child-signal|child-exit|child-stderr"
    local detail="($checks):none:none:none|($child):((getconf|ffmpeg|ffprobe):none|linker:($members)):none"
    detail+="|vendor-link:linker:($members):(agora-sdk|fdkaac|agora-ffmpeg|soundtouch|aosl)"
    detail+="|publisher-link:linker:publisher:agora-sdk|reader-link:linker:reader:(avformat|avcodec|avutil|swresample)"
    [[ $1 =~ ^rtc-probe-profile-v1:($detail)$ ]]
    return
  fi
  local pattern='^rtc-probe-node-v1:(bundle-metadata|scratch-create|bundle-member|scratch-copy|snapshot-digest|snapshot-mode|clock-load|clock-sample|profile-import|profile-verify|playback-receipt|bundle-unclassified|startup-or-check|hook-unverified|node-unclassified|replay-passed)'
  pattern+=':(Error|TypeError|RangeError|SyntaxError|ReferenceError|other|none):(EACCES|EPERM|EROFS|ENOSPC|ENOENT|EIO|ERR_DLOPEN_FAILED|ERR_MODULE_NOT_FOUND|ETIMEDOUT|other|none)$'
  [[ $1 =~ $pattern ]]
}

run_placed_loader() {
  local candidate=$1 source=$2 entrypoint=$3 loader=$4 probe_mode=$5 diagnostic=''
  shift 5
  if [[ $probe_mode != standard ]]; then diagnostic=$(cached_loader_diagnostic); fi
  docker run --rm --pull=never --network none --read-only --user 1000:1000 --tmpfs "$rtc_scratch" \
    --cap-drop ALL --security-opt no-new-privileges "$@" \
    -e BILI_RTC_RUNTIME=owned -e BILI_RTC_RUNTIME_SHA256 \
    -e "AGORA_APP_ID=$rtc_probe_key" -e "AGORA_APP_CERTIFICATE=$rtc_probe_key" \
    --entrypoint /bin/sh "$candidate" -ec '
      if [ "$4" != standard ]; then printf "%s\n" rtc-probe-shell-v1; fi
      test "$RELEASE_SHA" = "$1" || exit 70
      printf "%s  /app/src/server.js\n%s  /app/src/rtc-runtime.js\n" "$2" "$3" |
        sha256sum -c - >/dev/null || exit 71
      if [ "$4" != standard ]; then
        printf "%s  /opt/bili-rtc/runtime.json\n" "$BILI_RTC_RUNTIME_SHA256" |
          sha256sum -c - >/dev/null || exit 72
        printf "%s\n" rtc-probe-loader-v1
        loader_pid=
        launching=false
        stopping=false
        stop_loader() {
          stopping=true
          # A signal between the launch and assignment is handled once $! is known.
          if [ "$launching" = true ]; then return; fi
          trap "" TERM
          if [ -n "$loader_pid" ]; then
            if kill -TERM "$loader_pid" 2>/dev/null; then
              sleep 1
              kill -KILL "$loader_pid" 2>/dev/null || :
            fi
            wait "$loader_pid" 2>/dev/null || :
          fi
          exit 143
        }
        trap stop_loader TERM
        run_loader() {
          launching=true
          "$@" &
          loader_pid=$!
          launching=false
          if [ "$stopping" = true ]; then stop_loader; fi
          loader_status=0
          wait "$loader_pid" || loader_status=$?
          loader_pid=
          return "$loader_status"
        }
        run_loader_diagnostic() {
          preload=$(printf "%s" "$1" | base64 -w0) || return 73
          run_loader node --import "data:text/javascript;base64,$preload" \
            /app/src/server.js --check-rtc-runtime --require-playback-receipts 3>&1 >/dev/null
        }
        if [ "$4" = first-start ]; then
          run_loader_diagnostic "$5"
          exit $?
        fi
        if run_loader node /app/src/server.js --check-rtc-runtime --require-playback-receipts >/dev/null; then
          exit 0
        else
          official_status=$?
        fi
        run_loader_diagnostic "$5" || :
        exit "$official_status"
      fi
      exec node /app/src/server.js --check-rtc-runtime --require-playback-receipts >/dev/null
    ' sh "$source" "$entrypoint" "$loader" "$probe_mode" "$diagnostic" 2>/dev/null
}

placement_store_snapshot() {
  docker info --format '{{.ID}}|{{.Driver}}|{{range .DriverStatus}}{{if eq (index . 0) "driver-type"}}{{index . 1}}{{end}}{{end}}'
}

placement_store() {
  # Local snapshotters avoid image mounts that can fetch layers from a registry.
  case "$1" in
    "$2|overlayfs|io.containerd.snapshotter.v1") printf '%s\n' containerd ;;
    "$2|overlay2|") printf '%s\n' classic ;;
    *) return 46 ;;
  esac
}

placement_image_matches() {
  local resolved
  resolved=$(inspect_placed_image "$1") &&
    printf '%s\n' "$resolved" | jq -es --arg id "$2" \
      'length == 1 and .[0] == ["linux", "amd64", $id, true]' >/dev/null
}

verify_cached_candidate() {
  local mode=$1
  shift
  local ref=$5 expected_id=$6 store snapshot platform current detail probe_receipt probe_status=0
  platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}') &&
    [[ $platform == linux/amd64 ]] || return 44
  snapshot=$(placement_store_snapshot) && store=$(placement_store "$snapshot" "$cache_daemon") || return 46
  # The exact published single manifest commits to the approved OCI config.
  if [[ $store == containerd ]]; then expected_id=${ref##*@}; fi
  placement_image_matches "$ref" "$expected_id" || return 44
  current=$(placement_store_snapshot) && [[ $current == "$snapshot" ]] || return 46
  export BILI_RTC_RUNTIME_SHA256=$7
  probe_receipt=$(run_placed_loader "$ref" "$4" "$8" "$9" "$mode" \
    --platform linux/amd64 --no-healthcheck --log-driver none | read_placement_receipt) || probe_status=$?
  # Interpret process exit only alongside the matching in-container boundary.
  case "$probe_receipt/$probe_status" in
    ./125|./126|./127) return 47 ;;
    $'rtc-probe-shell-v1\n./70') return 48 ;;
    $'rtc-probe-shell-v1\n./71') return 49 ;;
    $'rtc-probe-shell-v1\n./72') return 50 ;;
    $'rtc-probe-shell-v1\nrtc-probe-loader-v1\n./0') [[ $mode == diagnose ]] || return 51 ;;
    $'rtc-probe-shell-v1\nrtc-probe-loader-v1\nrtc-probe-node-v1:replay-passed:none:none\n./0')
      [[ $mode == first-start ]] || return 51
      current=$(placement_store_snapshot) && [[ $current == "$snapshot" ]] || return 46
      return 53 ;;
    $'rtc-probe-shell-v1\nrtc-probe-loader-v1\n'*/[1-9]*)
      detail=${probe_receipt#*$'\nrtc-probe-loader-v1\n'}
      if [[ $detail == *$'\n.' ]] && cached_loader_detail "${detail%$'\n.'}"; then
        if [[ $mode == first-start ]]; then
          [[ $detail != $'rtc-probe-node-v1:replay-passed:none:none\n.' ]] || return 51
          current=$(placement_store_snapshot) && [[ $current == "$snapshot" ]] || return 46
        fi
        printf '%s\n' "${detail%$'\n.'}"
        return 52
      fi
      [[ $detail == . ]] && return 45
      return 51 ;;
    *) return 51 ;;
  esac
  current=$(placement_store_snapshot) && [[ $current == "$snapshot" ]] || return 46
  printf 'rtc-cached-loader-v1:verified:%s\n' "$store"
}

# Only installed in the protected pull program. Ignore ambient Docker targets.
pinned_placement_docker() {
  if [[ $1 == --config ]]; then
    local daemon
    daemon=$(command docker --host unix:///var/run/docker.sock "$1" "$2" info --format '{{.ID}}') &&
      [[ $daemon == "$placement_daemon" ]] || return 46
  fi
  command docker --host unix:///var/run/docker.sock "$@"
}

# Amend only the pinned selector prefix used before requesting the owner credential.
placement_rollback_selectors() {
  local selectors=$1 mode_check path_check image_checks marker_check
  mode_check=$'  [[ -f $1 && ! -L $1 && -O $1 && $(stat -c %a -- "$1") == 600 ]]'
  path_check=$'   $(realpath -- "$directory") == "$directory" &&\n   $rooms =~ ^[A-Za-z0-9_.-]+$ && $tls =~ ^[A-Za-z0-9_.-]+$ ]]'
  image_checks=$'[[ $(docker image inspect --format \'{{.Id}}\' "$app_image") == "$app_image" &&\n   $(docker image inspect --format \'{{.Id}}\' "$caddy_image") == "$caddy_image" ]]'
  marker_check=$'[[ $(marker) == "$RELEASE_SHA" ]]'
  [[ $selectors == *"$mode_check"* && $selectors == *"$path_check"* &&
     $selectors == *"$image_checks"* && $selectors == *"$marker_check"* ]] || return 1
  selectors=${selectors/"$mode_check"/'  [[ -f $1 && ! -L $1 && -O $1 ]] && placement_value_matches 600 stat -c %a -- "$1"'}
  selectors=${selectors/"$path_check"/$'   $rooms =~ ^[A-Za-z0-9_.-]+$ && $tls =~ ^[A-Za-z0-9_.-]+$ ]]\nplacement_value_matches "$directory" realpath -- "$directory"'}
  selectors=${selectors/"$image_checks"/$'placement_value_matches "$app_image" docker image inspect --format "{{.Id}}" "$app_image"\nplacement_value_matches "$caddy_image" docker image inspect --format "{{.Id}}" "$caddy_image"'}
  selectors=${selectors/"$marker_check"/'placement_value_matches "$RELEASE_SHA" marker'}
  printf '%s\n' "$selectors"
}

placement_value_matches() {
  local expected=$1 observed
  shift
  observed=$("$@") && [[ $observed == "$expected" ]]
}

# Embed the same byte budget in the historical pinned transport, which predates release_space.py.
emit_placement_space() {
  printf '%s\n' 'placement_space() {' 'local store' 'store=$(docker info --format "{{.DockerRootDir}}") || return 1'
  printf '%s\n' "python3 -IB - \"\$1\" \"\$HOME/.local/share/bili-watch-party-deploy\" \"\$store\" \"\${2:-rtc}\" <<'PY_SPACE'"
  cat scripts/release_space.py || return
  printf '%s\n' PY_SPACE '}'
}

verify_placed_candidate() {
  local ref=$5 config_id=$6 expected_id store snapshot platform current
  umask 077
  [[ -d $config && ! -L $config && -O $config ]]
  placement_value_matches 700 private_mode "$config"
  platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}') &&
    [[ $platform == linux/amd64 ]] || return 44
  snapshot=$(placement_store_snapshot) && store=$(placement_store "$snapshot" "$placement_daemon") || return 46
  expected_id=$config_id
  # The single registry manifest commits to the config. Containerd names the local image by that manifest.
  if [[ $store == containerd ]]; then expected_id=${ref##*@}; fi
  # The pinned pull helper expects the daemon's image ID, which can differ from the OCI config digest.
  rtc_image_ref=$ref rtc_image_id=$expected_id
  export BILI_RTC_RUNTIME_SHA256=$7
  exec 7<&0 </dev/null
  if placement_image_matches "$ref" "$expected_id"; then
    placement_space before 0 || return 47
    printf '%s\n' rtc-local-image-v1
  else
    placement_space before || return 47
    pull_rtc_candidate
  fi
  placement_space after 0 || return 47
  exec 7<&-
  placement_image_matches "$ref" "$expected_id" || return 44
  current=$(placement_store_snapshot) && [[ $current == "$snapshot" ]] || return 46
  run_placed_loader "$ref" "$4" "$8" "$9" standard \
    --platform linux/amd64 --no-healthcheck --log-driver none >/dev/null || return 45
  current=$(placement_store_snapshot) && [[ $current == "$snapshot" ]] || return 46
  printf '%s\n' rtc-image-cached-v1
}

read_placement_receipt() {
  head -c 128 | tr -c '[:print:]\n' '?' || return
  # Do not close the pipe before SSH exits. A burst must not replace its status.
  cat >/dev/null && printf '.'
}

item116_successor_pins() {
  printf '%s %s %s\n' \
    ghcr.io/plutoless/bili-watch-party@sha256:e2ba8bc786aab8fa7bd8b7f1e06f8dce0e13665c1c2973291e25d8c50ef6f09b \
    sha256:06e50568454de4bb2a588b5e34bd2724f33d080b191e07ebafef5a6098f0f635 \
    5fbf4e31ac6d9e57511ba8daf7bedd327a8f9631b531bd7ba91acd2dc4322437
}

pull_preflight() {
  local entrypoint loader selectors program command marker='' receipt pid phase ssh_status=0 sent=false
  local lock_line=$'\nflock -sn 9\n'
  local -a pins=(
    2aaa2d844a6ea3dd9ef0b74e088acf85c7c2dedc
    sha256:2fcc3accde8f94dc831360711211bee2f9e711adc352a99dbd5f1c25e4cbe51c
    sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
    "$RELEASE_SHA"
  )
  if [[ $rtc_cache_only == true ]]; then
    pins+=(
      ghcr.io/plutoless/bili-watch-party@sha256:af95caaf29a1afb5348344bd87c2567119263ee4f596e4f655b2c9943c9cbeec
      sha256:bac668607961802359c24550c78a433a71b9c5cdc836283e84ed01fdff991c95
      97bb51f83e7ae520f3868075a474f5325480eecdbd23fe3a10cdae73fc0c3c3b
    )
  else
    local -a successor_pins
    IFS=' ' read -r -a successor_pins < <(item116_successor_pins) &&
      [[ ${#successor_pins[@]} == 3 ]] || fail 'RTC successor pins unavailable.'
    pins+=("${successor_pins[@]}")
  fi
  entrypoint=$(git show "$RELEASE_SHA:src/server.js" | sha256sum)
  loader=$(git show "$RELEASE_SHA:src/rtc-runtime.js" | sha256sum)
  entrypoint=${entrypoint%% *} loader=${loader%% *}
  [[ $entrypoint =~ ^[0-9a-f]{64}$ && $loader =~ ^[0-9a-f]{64}$ ]] || fail 'RTC preflight source digest unavailable.'
  pins+=("$entrypoint" "$loader")

  # Reuse the pinned rollback selectors, existing shared-lock acquisition and
  # RTC-off check. Stop before reading media settings or invoking Compose.
  git show "$RELEASE_SHA:scripts/production-rollback-remote.sh" >"$work/rollback.sh"
  grep -Fxq 'host_env="$config/compose.env"' "$work/rollback.sh" || fail 'RTC preflight rollback boundary unavailable.'
  selectors=$(sed '/^host_env=/,$d' "$work/rollback.sh")
  program=$(
    if [[ $rtc_cache_only == true ]]; then
      cache_rollback_selectors "$selectors" && declare -f inspect_placed_image || exit 1
      if [[ $rtc_cached_loader == true ]]; then
        git show "$RELEASE_SHA:scripts/deploy-rtc-gate.sh" | sed -n '/^rtc_scratch=/p; /^rtc_probe_key=/p' &&
        declare -f read_placement_receipt cached_loader_diagnostic cached_loader_detail run_placed_loader \
          placement_store_snapshot placement_store placement_image_matches verify_cached_candidate &&
        printf 'verify_cached_candidate %s "$@"\n' "$rtc_cached_loader_mode"
      else
        declare -f observe_placed_candidate && printf '%s\n' 'observe_placed_candidate "$@"'
      fi
    else
      [[ $selectors == *"$lock_line"* ]] || exit 1
      selectors=${selectors/"$lock_line"/$'\nflock -xn 9\nplacement_daemon=$(docker info --format "{{.ID}}")\n[[ -n $placement_daemon ]]\n'}
      selectors=$(placement_rollback_selectors "$selectors") || exit 1
      declare -f pinned_placement_docker placement_value_matches &&
      printf '%s\n' 'unset DOCKER_HOST DOCKER_CONTEXT' 'docker() { pinned_placement_docker "$@"; }' "$selectors" &&
      git show "$RELEASE_SHA:scripts/deploy-rtc-gate.sh" &&
      printf '%s\n' 'private_mode() { stat -c "%a" -- "$1"; }' 'fail() { placement_pull_failure "$@"; }' &&
      emit_placement_space &&
      declare -f placement_pull_failure run_placed_loader inspect_placed_image \
        placement_store_snapshot placement_store placement_image_matches verify_placed_candidate &&
      printf '%s\n' 'verify_placed_candidate "$@"'
    fi
  ) || fail 'RTC preflight source unavailable.'
  printf -v command "timeout -k 10s 240s env -u BASH_ENV bash --noprofile --norc -c '%s' bash" "${program//\'/\'\\\'\'}"
  printf -v command '%s %s' "$command" "${pins[*]}"

  if [[ $rtc_cache_only == true ]]; then
    if [[ $rtc_cached_loader == true ]]; then current_main; fi
    receipt=$(timeout -k 10s 260s "${ssh_command[@]}" "$command" </dev/null 2>/dev/null |
      read_placement_receipt) || ssh_status=$?
    if [[ $rtc_cached_loader == true ]]; then
      case "$ssh_status" in
        0) ;;
        44) fail 'RTC cached image identity is unverified.' ;;
        45) fail 'RTC cached runtime manifest verified and loader outcome unverified.' ;;
        46) fail 'RTC cached loader requires the known local image store.' ;;
        47) fail 'RTC cached loader Docker launch or command start is unverified.' ;;
        48) fail 'RTC cached loader release marker is unverified.' ;;
        49) fail 'RTC cached loader source hash is unverified.' ;;
        50) fail 'RTC cached loader runtime manifest is unverified.' ;;
        51) fail 'RTC cached loader failure stage is unverified.' ;;
        52)
          [[ $receipt == *$'\n.' ]] && cached_loader_detail "${receipt%$'\n.'}" ||
            fail 'RTC cached loader diagnostic receipt is unverified.'
          current_main
          if [[ $rtc_cached_loader_mode == first-start ]]; then
            fail "RTC cached loader first-start diagnostic only: ${receipt%$'\n.'}"
          fi
          fail "RTC cached loader diagnostic replay: ${receipt%$'\n.'}" ;;
        53)
          [[ $rtc_cached_loader_mode == first-start && $receipt == . ]] ||
            fail 'RTC cached loader diagnostic receipt is unverified.'
          current_main
          fail 'RTC cached loader instrumented first start passed. Qualification remains unverified.' ;;
        *) fail 'RTC cached loader preflight is unverified.' ;;
      esac
      [[ $rtc_cached_loader_mode == diagnose ]] ||
        fail 'RTC cached loader diagnostic receipt is unverified.'
      case "$receipt" in
        $'rtc-cached-loader-v1:verified:containerd\n.'|$'rtc-cached-loader-v1:verified:classic\n.') ;;
        *) fail 'RTC cached loader receipt is unverified.' ;;
      esac
    else
      [[ $ssh_status == 0 ]] || fail 'RTC cache observation unverified.'
      local identity_receipt='^rtc-cache-identity-v1:linux/amd64:(linux/(amd64|arm64)|other|unknown):'
      identity_receipt+='(config|manifest|other|unknown):(match|absent|unknown):'
      identity_receipt+='(containerd|not-reported|unknown):([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|unknown)'$'\n''\.$'
      case "$receipt" in
        $'rtc-cache-observation-v1:exact-image-cached\n.'|$'rtc-cache-observation-v1:image-id-absent\n.'|\
        $'rtc-cache-observation-v1:digest-unverified\n.') ;;
        *) [[ $receipt =~ $identity_receipt ]] || fail 'RTC cache observation receipt unverified.' ;;
      esac
    fi
    current_main
    printf '%s\n' "${receipt%$'\n.'}"
    return
  fi

  mkfifo "$work/pull-in" "$work/pull-out"
  timeout -k 10s 260s "${ssh_command[@]}" "$command" <"$work/pull-in" >"$work/pull-out" 2>/dev/null &
  pid=$!
  exec 7>"$work/pull-in" 6<"$work/pull-out"
  if IFS= read -r -n 64 marker <&6 && (current_main) && validate_ghcr_reader && (current_main); then
    if [[ $marker == rtc-local-image-v1 ]]; then
      sent=true
    elif [[ $marker == rtc-ghcr-reader-v1 ]] && (printf '%s\n' "$GHCR_PULL_USERNAME" "$GHCR_PULL_TOKEN" >&7); then
      sent=true
    fi
  fi
  unset GHCR_PULL_USERNAME GHCR_PULL_TOKEN
  exec 7>&-
  receipt=$(read_placement_receipt <&6)
  exec 6<&-
  wait "$pid" || ssh_status=$?
  [[ $ssh_status != 47 ]] || fail 'Insufficient or unconfirmed image placement headroom.'
  [[ $sent == true ]] || fail 'RTC preflight refused before credential transfer.'
  if [[ $ssh_status != 0 || $receipt != $'rtc-image-cached-v1\n.' ]]; then
    if [[ $receipt != . && $receipt != $'Cannot remove private GHCR pull configuration.\n.' ]]; then
      fail 'rtc-placement:receipt-unverified'
    fi
    case "$ssh_status" in
      40) phase=credential-reply ;;
      41) phase=private-login ;;
      42) phase=private-config ;;
      43) phase=registry-pull ;;
      44) phase=image-identity ;;
      45) phase=isolated-loader ;;
      46) phase=daemon-or-store ;;
      124|137) phase=timeout-or-kill-origin-unverified ;;
      255) phase=ssh-session ;;
      0) phase=receipt-unverified ;;
      *) phase=remote-unclassified ;;
    esac
    if [[ $receipt != . ]]; then
      if [[ $ssh_status == 1 ]]; then phase=private-cleanup; else phase+=+private-cleanup; fi
    fi
    fail "rtc-placement:$phase"
  fi
  current_main
  printf '%s\n' 'RTC preflight verified the pinned Linux AMD64 image and loader.'
}

current_main
if [[ $rtc_pull_preflight == true ]]; then
  check_ssh_settings
  prepare_ssh
  pull_preflight
  exit
fi
printf '生产发布目标 %s\n' "$RELEASE_SHA"
if [[ -n $rtc_approval ]]; then
  [[ $rtc_approval =~ ^[0-9a-f]{64}$ ]] || fail 'Invalid RTC release approval digest.'
  [[ $rtc_app =~ ^[0-9a-fA-F]{32}$ && $rtc_certificate =~ ^[0-9a-fA-F]{32}$ ]] ||
    fail 'Missing or invalid RTC signing configuration.'
fi

for name in API_ORIGIN WEB_ORIGIN VERCEL_ORG_ID VERCEL_PROJECT_ID VERCEL_TOKEN; do
  [[ -n ${!name:-} ]] || fail "缺少生产发布配置 $name。"
done
if [[ $stage_only == false ]]; then check_ssh_settings; fi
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
if [[ $stage_only == true ]]; then
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  [[ $(vercel --version) == 66.6.0 ]] || fail 'Unexpected Vercel CLI version.'
else
  prepare_ssh

  backend_sources=(
    Dockerfile .dockerignore compose.yaml compose.release.yaml compose.rtc.yaml compose.rtc.registry.yaml
    compose.rtc.release.yaml compose.rtc.rollback.yaml Caddyfile package.json package-lock.json src public
    web scripts/build-web.js native/opening/startup-profile.mjs scripts/deploy-backend.sh scripts/deploy-rtc-gate.sh
  )
  if [[ $rtc_owner_pull == false ]]; then
    backend_sources+=(scripts/release_space.py scripts/release_cleanup.py scripts/release-compose.sh)
  fi
  git archive --format=tar --output="$work/backend.tar" "$RELEASE_SHA" -- "${backend_sources[@]}"
  if [[ $rtc_owner_pull == true ]]; then
    # Replace only the release gate with the checked-out transport revision. App and Compose
    # inputs, the backend launcher, and the web archive still come from the qualified SHA.
    mkdir "$work/backend-archive"
    tar -xpf "$work/backend.tar" -C "$work/backend-archive"
    {
      git show "$checkout_sha:scripts/deploy-rtc-gate.sh" &&
        printf '\n%s\n' 'rtc_owner_activation=true' &&
        emit_placement_space &&
        declare -f item116_successor_pins pinned_placement_docker placement_store_snapshot placement_store \
          inspect_placed_image placement_image_matches run_placed_loader
    } >"$work/backend-archive/scripts/deploy-rtc-gate.sh" || fail 'RTC activation transport cannot be archived.'
    tar -cf "$work/backend.tar" -C "$work/backend-archive" .
  fi
fi
mkdir -p "$work/web/.vercel"
git archive "$RELEASE_SHA" vercel.json package.json package-lock.json public scripts/build-web.js src/rtc-web.js src/cover.js web |
  tar -x -C "$work/web"
printf '{"orgId":"%s","projectId":"%s","settings":{"framework":null,"nodeVersion":"24.x","installCommand":"npm ci --include=dev --no-audit --no-fund"}}\n' \
  "$VERCEL_ORG_ID" "$VERCEL_PROJECT_ID" >"$work/web/.vercel/project.json"
vercel_cli=(vercel --cwd "$work/web")
printf '网页构建 %s\n' "$RELEASE_SHA"
env -u VERCEL_TOKEN -u VERCEL_AUTOMATION_BYPASS_SECRET \
  "${vercel_cli[@]}" build --prod >/dev/null 2>&1 || fail 'Vercel 网页构建失败。'
static="$work/web/.vercel/output/static"
index="$static/index.html"
grep -Fq "name=\"watch-release\" content=\"$RELEASE_SHA\"" "$index" 2>/dev/null ||
  fail 'Vercel 产物缺少通过验证的提交标识。'
[[ -s $static/style.css ]] || fail 'Vercel 产物缺少网页样式。'
entry_assets=("$static"/assets/entry-*.js)
rtc_assets=("$static"/assets/room-rtc-*.js)
[[ ${#entry_assets[@]} == 1 && -s ${entry_assets[0]} &&
   ${#rtc_assets[@]} == 1 && -s ${rtc_assets[0]} ]] &&
  grep -Fq "src=\"/assets/${entry_assets[0]##*/}\"" "$index" ||
  fail 'Vercel 产物缺少 React 入口或 RTC 脚本。'

media_origin_allowed() {
  awk -v origin="$MEDIA_ORIGIN" '
    /<meta http-equiv="Content-Security-Policy" content="/ {
      policy = $0
      sub(/^.*<meta http-equiv="Content-Security-Policy" content="/, "", policy)
      sub(/".*$/, "", policy)
      count = split(policy, directives, ";")
      for (i = 1; i <= count; i++) {
        sub(/^[[:space:]]+/, "", directives[i])
        fields = split(directives[i], tokens, /[[:space:]]+/)
        if (tokens[1] == "media-src") {
          for (j = 2; j <= fields; j++) if (tokens[j] == origin) allowed = 1
          exit
        }
      }
    }
    END { exit !allowed }
  ' "$1"
}
if [[ -n ${MEDIA_ORIGIN:-} ]]; then
  media_origin_allowed "$index" || fail 'Vercel 产物未允许配置的 R2 媒体源。'
fi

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

check_web() {
  local origin=$1 status path asset
  shift
  for path in / /index.html /pair /rooms/00000000-0000-4000-8000-000000000000; do
    status=$(curl_request "$@" -o "$work/page" -w '%{http_code}' "$origin$path?release=$RELEASE_SHA") &&
      [[ $status == 200 ]] && cmp -s "$index" "$work/page" || return 1
  done
  for asset in "$static/style.css" "${entry_assets[0]}" "${rtc_assets[0]}"; do
    status=$(curl_request "$@" -o "$work/page" -w '%{http_code}' "$origin/${asset#"$static/"}?release=$RELEASE_SHA") &&
      [[ $status == 200 ]] && cmp -s "$asset" "$work/page" || return 1
  done
}

printf '%s\n' 'Vercel 正式域名配置检查与候选网页部署'
[[ $(vercel_api "/v9/projects/$VERCEL_PROJECT_ID/domains/$web_host") == 200 ]] &&
  jq -e '.verified == true and .redirect == null and .gitBranch == null' \
    "$work/vercel-response" >/dev/null 2>&1 || fail 'Vercel 正式域名未验证或未绑定到项目的生产环境。'
# A previous workflow may have exited while its provider request was still running.
for ((attempt = 0; attempt < 25; attempt++)); do
  [[ $(vercel_api "/v9/projects/$VERCEL_PROJECT_ID") == 200 ]] ||
    fail 'Could not read the project promotion status.'
  promotion_status=$(jq -er --arg project "$VERCEL_PROJECT_ID" '
    select(.id == $project and (.rollingRelease | not)) |
    if .lastAliasRequest == null then "idle" else .lastAliasRequest.jobStatus end' "$work/vercel-response") ||
    fail 'Project promotion status unconfirmed.'
  case "$promotion_status" in
    idle|succeeded|failed|skipped) break ;;
    in-progress|pending)
      (( attempt < 24 )) || fail 'Previous web promotion is still active.'
      sleep 5 ;;
    *) fail 'Project promotion status unconfirmed.' ;;
  esac
done
prior=$(active_web) || fail '无法读取上一个正式网页部署。'
if [[ $ci_r2 == 1 ]]; then
  # The current page must support media published by the new backend before promotion.
  [[ -n $prior && $(curl_request -H 'Cache-Control: no-cache' -o "$work/prior-page" \
    -w '%{http_code}' "$WEB_ORIGIN/") == 200 ]] &&
    media_origin_allowed "$work/prior-page" ||
    fail '正式网页尚未允许 R2 媒体源。请先只配置 MEDIA_ORIGIN 并发布网页。'
fi
if [[ $stage_only == true ]]; then
  [[ $prior =~ ^dpl_[A-Za-z0-9]+$ && $prior == "${STAGE_PREDECESSOR:-}" ]] || fail 'Approved web predecessor changed.'
  current_main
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
if [[ $stage_only == true ]]; then
  [[ $staged_id != "$prior" && $(active_web) == "$prior" ]] || fail 'Live alias changed during staging.'
  if [[ -n ${STAGE_WEB_HASHES:-} ]]; then
    (cd "$static" && sha256sum index.html style.css "${entry_assets[0]#"$static/"}" "${rtc_assets[0]#"$static/"}") > "$STAGE_WEB_HASHES"
  fi
  printf '%s\n' "$staged_id" >&3
  exit 0
fi
if [[ $ci_r2 == 1 && $(active_web) != "$prior" ]]; then
  fail '正式网页部署已变化，未启用 CI 的 R2 配置。'
fi
if [[ -n $rtc_approval ]]; then
  [[ $prior =~ ^dpl_[A-Za-z0-9]+$ ]] && current_prior=$(active_web) && [[ $current_prior == "$prior" ]] ||
    fail 'RTC release requires a stable predecessor web deployment.'
  prior_status=$(vercel_api "/v13/deployments/$prior") && [[ $prior_status == 200 ]] &&
    jq -e --arg id "$prior" --arg project "$VERCEL_PROJECT_ID" \
      '.id == $id and .projectId == $project and .target == "production" and .readyState == "READY"' \
      "$work/vercel-response" >/dev/null 2>&1 || fail 'RTC predecessor web deployment is unavailable.'
fi

remote_command='set +x
  set -euo pipefail
  umask 077
  root="$HOME/.local/share/bili-watch-party-deploy"
  private_dir() {
    local mode
    [[ -d $1 && ! -L $1 && -O $1 ]] &&
      { mode=$(stat -c "%a" "$1" 2>/dev/null) || mode=$(stat -f "%Lp" "$1" 2>/dev/null); } &&
      [[ $mode == 700 ]]
  }
  IFS= read -r inventory
  IFS= read -r app_publication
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
  IFS= read -r rtc_approval
  if [[ -n $rtc_approval ]]; then
    unset rtc_app rtc_certificate
    IFS= read -r rtc_prior
    IFS= read -r rtc_app
    IFS= read -r rtc_certificate
  fi
  IFS= read -r archive_size
  [[ $archive_size =~ ^[1-9][0-9]{0,11}$ ]]
  {
    mkdir -p "$root"
    private_dir "$root" || { echo "后台发布根目录须由部署账号拥有且权限为 0700。"; exit 1; }
    mkdir -p "$root/releases" "$root/r2-config"
    private_dir "$root/releases" || { echo "后台源码目录须由部署账号拥有且权限为 0700。"; exit 1; }
    private_dir "$root/r2-config" || { echo "后台 R2 配置目录须由部署账号拥有且权限为 0700。"; exit 1; }
    [[ ! -L $root/deploy.lock && ( ! -e $root/deploy.lock || ( -f $root/deploy.lock && -O $root/deploy.lock ) ) ]] ||
      { echo "后台发布锁文件无效。"; exit 1; }
  }
  exec 9>"$root/deploy.lock"
  flock -w 120 9 || { echo "后台发布锁超时。"; exit 1; }
  {
    frame=$(mktemp "$root/.rtc-archive.XXXXXXXX")
    cleanup_frame() { rm -f -- "$frame" 2>/dev/null || :; }
    trap cleanup_frame EXIT
    head -c "$archive_size" >"$frame" &&
      frame_size=$(wc -c <"$frame") &&
      [[ ${frame_size//[[:space:]]/} == "$archive_size" ]] ||
      { echo "RTC release source archive is incomplete."; exit 1; }
  }
  dir=$(mktemp -d "$root/releases/$1.XXXXXXXX")
  if [[ -n $inventory ]]; then printf "%s\n" "$inventory" >"$dir/.release-inventory.json"; fi
  # Keep tracked source readable by the image user inside the private host directory.
  tar -xpf "$frame" -C "$dir"
  rm -f -- "$frame"
  trap - EXIT
  r2_file=
  if [[ $ci_r2 == 1 ]]; then
    r2_file="$root/r2-config/${dir##*/}.env"
    (set -o noclobber; printf "%s\n" "MEDIA_ORIGIN=$r2_media_origin" "R2_ACCOUNT_ID=$r2_account" \
      "R2_BUCKET=$r2_bucket" "R2_ACCESS_KEY_ID=$r2_access" "R2_SECRET_ACCESS_KEY=$r2_secret" >"$r2_file")
    : >"$dir/.ci-r2"
    unset r2_media_origin r2_account r2_bucket r2_access r2_secret
  fi
  export BILI_APP_PUBLICATION="$app_publication"
  if [[ -n $rtc_approval ]]; then
    bash "$dir/scripts/deploy-backend.sh" "$dir" "$@" "$r2_file" "$rtc_approval" "$rtc_prior" \
      7<&0 8< <(printf "%s\n" "$rtc_app" "$rtc_certificate") </dev/null
  else
    bash "$dir/scripts/deploy-backend.sh" "$dir" "$@" "$r2_file" 7<&0 </dev/null
  fi'
write_backend_archive() {
  printf '%s\n' "$inventory" "$app_publication" "$ci_r2" || return
  if [[ $ci_r2 == 1 ]]; then
    printf '%s\n' "$MEDIA_ORIGIN" "${r2_values[@]}" || return
  fi
  printf '%s\n' "$rtc_approval" || return
  if [[ -n $rtc_approval ]]; then
    printf '%s\n' "$prior" "$rtc_app" "$rtc_certificate" || return
  fi
  printf '%s\n' "$archive_size" || return
  cat "$work/backend.tar"
}
backend_command="bash -c '$remote_command' bash $RELEASE_SHA $API_ORIGIN $WEB_ORIGIN"
inventory=$(python3 -B scripts/release_cleanup.py --inventory "$RELEASE_SHA" --archive-paths "${backend_sources[@]}") || fail 'Cannot inventory deployment archive.'
app_publication=
if [[ -n ${BILI_APP_PUBLICATION:-} ]]; then
  app_publication=$(jq -ce . <<<"$BILI_APP_PUBLICATION") || fail 'Invalid App publication receipt.'
fi
{
  archive_size=$(wc -c <"$work/backend.tar")
  archive_size=${archive_size//[[:space:]]/}
  mkfifo "$work/backend-in" "$work/backend-out"
  "${ssh_command[@]}" "$backend_command" <"$work/backend-in" >"$work/backend-out" 2>"$work/ssh-error" &
  backend_pid=$!
  exec 7>"$work/backend-in" 6<"$work/backend-out"
  # The receipt-required registry branch asks once over the authenticated
  # connection. Legacy approvals never request or receive these credentials.
  archive_status=0
  (write_backend_archive) >&7 || archive_status=$?
  if (( archive_status != 0 )); then
    exec 7>&-
  fi
  while IFS= read -r backend_line <&6; do
    if [[ $backend_line == 'rtc-ghcr-reader-v1' ]]; then
      if (( archive_status == 0 )) && { [[ $rtc_owner_pull == false ]] || (current_main); } &&
        validate_ghcr_reader && { [[ $rtc_owner_pull == false ]] || (current_main); }; then
        (printf '%s\n' "$GHCR_PULL_USERNAME" "$GHCR_PULL_TOKEN" >&7) || :
      fi
      unset GHCR_PULL_USERNAME GHCR_PULL_TOKEN
      exec 7>&-
    else
      printf '%s\n' "$backend_line"
    fi
  done
  exec 6<&- 7>&-
  unset GHCR_PULL_USERNAME GHCR_PULL_TOKEN
  ssh_status=0
  wait "$backend_pid" || ssh_status=$?
  (( archive_status == 0 && ssh_status == 0 )) || fail '后台部署失败，正式网页未切换。'
}

check_backend() {
  local status
  status=$(curl_request -H "Origin: $WEB_ORIGIN" -D "$work/headers" -o "$work/backend" \
    -w '%{http_code}' "$API_ORIGIN/api/release") && [[ $status == 200 ]] &&
    jq -e --arg sha "$RELEASE_SHA" '.sha == $sha' "$work/backend" >/dev/null 2>&1 &&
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
last_backend=$RELEASE_SHA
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

printf '%s\n' '切换 Vercel 正式网页并检查 HTTPS'
promote "$staged_id" || fail "网页切换失败；目标及最后确认的后台版本 $RELEASE_SHA，网页当前版本未确认。"
retry_check 12 check_promoted_web || fail "网页 HTTPS 验证失败；目标及最后确认的后台版本 $RELEASE_SHA，网页当前版本未确认。"
last_web=$RELEASE_SHA
retry_check 6 check_backend || fail "后台复查失败；目标及最后确认的网页版本 $RELEASE_SHA，后台当前版本未确认。"
printf '发布通过，后台 %s，网页 %s。\n' "$RELEASE_SHA" "$RELEASE_SHA"
"${ssh_command[@]}" "python3 -IB - --expected-release $RELEASE_SHA" <scripts/release_cleanup.py ||
  { rc=$?; [[ $rc == 2 ]] || fail 'Release healthy; locked artifact cleanup incomplete.';
    printf '%s\n' 'Release healthy; artifact cleanup skipped. Operational acceptance is pending.'; }
