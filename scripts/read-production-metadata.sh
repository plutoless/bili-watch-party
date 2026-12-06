#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
export LC_ALL=C

fail() { printf 'metadata:%s\n' "$1" >&2; exit 1; }

# Production currently uses the default port. Fail closed if the setting
# changes, so the port value itself never has to enter the Actions step log.
[[ ${USES_DEFAULT_SSH_PORT:-} == true &&
   ${DEPLOY_SSH_HOST:-} =~ ^[a-zA-Z0-9][a-zA-Z0-9.:-]*$ &&
   ${DEPLOY_SSH_USER:-} =~ ^[a-zA-Z_][a-zA-Z0-9_-]*$ &&
   -n ${DEPLOY_SSH_KEY:-} && -n ${DEPLOY_SSH_KNOWN_HOSTS:-} ]] ||
  fail ssh-config

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
printf '%s\n' "$DEPLOY_SSH_KEY" >"$work/key"
printf '%s\n' "$DEPLOY_SSH_KNOWN_HOSTS" >"$work/known_hosts"
unset DEPLOY_SSH_KEY DEPLOY_SSH_KNOWN_HOSTS
ssh-keygen -F "$DEPLOY_SSH_HOST" -f "$work/known_hosts" >/dev/null 2>&1 ||
  fail ssh-pin-missing

ssh_command=(ssh -F /dev/null -T -p 22 -i "$work/key"
  -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes
  -o "UserKnownHostsFile=$work/known_hosts" -o GlobalKnownHostsFile=/dev/null
  -o ClearAllForwardings=yes -o ForwardAgent=no
  -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3
  "$DEPLOY_SSH_USER@$DEPLOY_SSH_HOST")

# Use the release script's pinned "true" preflight. Classify bounded stderr
# locally and retain only its first recognized code, never the raw text.
# Drain the rest so closing the classifier's input cannot interrupt SSH.
auth_status=0
auth_reason=$(timeout -k 5s 20s "${ssh_command[@]}" true </dev/null 2>&1 >/dev/null |
  { head -c 4096 2>/dev/null; cat >/dev/null 2>&1; } | awk '
    { line = tolower($0) }
    !code && line ~ /host key verification failed|host identification has changed|no matching host key type/ { code = "ssh-host-key" }
    !code && line ~ /load key .*:|invalid format|unprotected private key file/ { code = "ssh-client-key" }
    !code && (line ~ /^(ssh: |debug1: )connect to (host|address) .+ port [0-9]+: permission denied$/ ||
      line ~ /could not resolve hostname|connection (refused|timed out|reset|closed)|no route to host|network is unreachable/) {
      code = "ssh-transport"
    }
    !code && (line ~ /^[^[:space:]@]+@[^[:space:]@]+: permission denied \([[:alnum:],_-]*\)\.?$/ ||
      line ~ /^(ssh: )?no supported authentication methods([[:space:]:.]|$)/) {
      code = "ssh-authentication"
    }
    END { print (code ? code : "ssh-preflight-unclassified") }
  ') || auth_status=$?
case "$auth_status" in
  0) ;;
  124) fail ssh-preflight-timeout ;;
  137) fail ssh-preflight-interrupted ;;
  255) fail "$auth_reason" ;;
  *) fail ssh-preflight-unclassified ;;
esac

read_status=0
timeout -k 5s 90s "${ssh_command[@]}" 'timeout -k 5s 65s env -u BASH_ENV bash --noprofile --norc -s' \
  <scripts/production-metadata-remote.sh 2>/dev/null | head -c 4097 >"$work/receipt" 2>/dev/null || read_status=$?
[[ $(wc -c <"$work/receipt") -le 4096 ]] || fail receipt-size
if ! { IFS= read -r entry <"$work/receipt" && [[ $entry == metadata-entry-v1 ]]; }; then
  [[ $read_status != 124 ]] || fail remote-entry-timeout
  fail remote-entry-unconfirmed
fi
# These exits are attributable to the probe only after its entry marker.
case "$read_status" in
  0) ;;
  30) fail remote-lock ;;
  31) fail remote-config ;;
  32) fail remote-identity ;;
  33) fail remote-abi ;;
  34) fail remote-receipt ;;
  124) fail remote-read-timeout ;;
  137) fail remote-read-interrupted ;;
  *) fail remote-read-unclassified ;;
esac

# Reconstruct the single public receipt from bounded, allowlisted fields.
tail -n +2 "$work/receipt" 2>/dev/null | jq -es --arg signer "${SIGNER_CONFIGURED:-}" '
  def value($pattern): if type == "string" and test("\\A(" + $pattern + ")\\z") then . else "unknown" end;
  def status($choices): . as $v | if $choices | index($v) then $v else "unknown" end;
  def version: value("[0-9]{1,3}(\\.[0-9]{1,3}){1,2}");
  def toolVersion: value("[0-9]{1,2}\\.[0-9]{1,2}\\.[0-9]{1,2}(-[0-9]{1,3}\\+deb[0-9]{1,3}u[0-9]{1,3})?");
  def platform: status(["linux/arm64", "linux/amd64", "linux/arm", "linux/ppc64le", "linux/s390x", "windows/amd64"]);
  def image: value("sha256:[0-9a-f]{64}");
  def sonames:
    . as $cache |
    ["libavformat.so.59", "libavcodec.so.59", "libavutil.so.57", "libswresample.so.4"] |
    map(. as $name | {key: $name, value: (
      if $cache | type == "object" and (.[$name] | type == "boolean")
      then $cache[$name] else "unknown" end
    )}) | from_entries;
  def matches($required): if . == "unknown" then null else . == $required end;
  select(length == 1 and (.[0] | type == "object")) | .[0] |
  {
    docker_host: (.docker_host | platform),
    app_image_platform: (.app_image_platform | platform),
    app_node_platform: (.app_node_platform | platform),
    app_image: (.app_image | image),
    caddy_image: (.caddy_image | image),
    caddy_health: (.caddy_health | status(["healthy", "no-check-configured"])),
    release: (.release | value("[0-9a-f]{40}")),
    app_uid: (.app_uid | value("(0|[1-9][0-9]{0,9})")),
    node: (.node | value("v[0-9]{1,3}\\.[0-9]{1,3}\\.[0-9]{1,3}")),
    node_modules_abi: (.node_modules_abi | value("[0-9]{1,3}")),
    napi: (.napi | value("[0-9]{1,2}")),
    glibc: (.glibc | version),
    ffmpeg: (.ffmpeg | toolVersion),
    ffprobe: (.ffprobe | toolVersion),
    libav_sonames: (.libav_sonames | sonames),
    item114_app_loader: (.item114_app_loader | status(["exact-reviewed-bytes", "released-predecessor", "other"])),
    signer_configured: (if $signer == "true" then "both-present"
      elif $signer == "false" then "incomplete" else "unknown" end),
    signer_validated: "unverified"
  } |
  select(all(.app_image, .caddy_image, .caddy_health, .release; . != "unknown")) |
  [
    ((.docker_host, .app_image_platform, .app_node_platform) | matches("linux/arm64")),
    (.app_uid | matches("1000")), (.node | matches("v24.23.0")),
    (.node_modules_abi | matches("137")), (.napi | matches("10")), (.glibc | matches("2.36")),
    ((.ffmpeg, .ffprobe) | matches("5.1.9-0+deb12u1")),
    (.libav_sonames[] | matches(true))
  ] as $checks |
  .item114_app_abi = (
    if any($checks[]; . == false) then "mismatch"
    elif all($checks[]; . == true) then "matches-observed-requirements"
    else "unknown" end
  )
' 2>/dev/null || fail receipt-invalid
