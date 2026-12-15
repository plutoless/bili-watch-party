#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
export LC_ALL=C

fail() { printf 'rtc-qualification:%s\n' "$1" >&2; exit 1; }
[[ ${RTC_APPROVAL_EMPTY:-} == true ]] || fail rtc-approval-present
[[ ${GITHUB_SHA:-} =~ ^[0-9a-f]{40}$ && ${USES_DEFAULT_SSH_PORT:-} == true &&
   ${DEPLOY_SSH_HOST:-} =~ ^[a-zA-Z0-9][a-zA-Z0-9.:-]*$ &&
   ${DEPLOY_SSH_USER:-} =~ ^[a-zA-Z_][a-zA-Z0-9_-]*$ &&
   -n ${DEPLOY_SSH_KEY:-} && -n ${DEPLOY_SSH_KNOWN_HOSTS:-} ]] || fail ssh-config
work=$(mktemp -d) || fail runner-scratch
trap 'rm -rf -- "$work"' EXIT
printf '%s\n' "$DEPLOY_SSH_KEY" >"$work/key"
printf '%s\n' "$DEPLOY_SSH_KNOWN_HOSTS" >"$work/known_hosts"
unset DEPLOY_SSH_KEY DEPLOY_SSH_KNOWN_HOSTS
ssh-keygen -F "$DEPLOY_SSH_HOST" -f "$work/known_hosts" >/dev/null 2>&1 || fail ssh-pin-missing
ssh_command=(ssh -F /dev/null -T -p 22 -i "$work/key" -o BatchMode=yes -o IdentitiesOnly=yes
  -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$work/known_hosts" -o GlobalKnownHostsFile=/dev/null
  -o ClearAllForwardings=yes -o ForwardAgent=no
  -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 "$DEPLOY_SSH_USER@$DEPLOY_SSH_HOST")

# Match the release App's Docker inputs and add only the two reviewed native trees.
git -c tar.umask=0022 archive --format=tar "$GITHUB_SHA" -- Dockerfile .dockerignore package.json package-lock.json \
  src public web scripts/build-web.js native/opening/startup-profile.mjs native/rtc/inputs native/rtc/recipe \
  >"$work/source.tar" 2>/dev/null || fail source-archive
(( $(wc -c <"$work/source.tar") <= 1048576 )) || fail source-size
archive=$(sha256sum "$work/source.tar")
dockerfile=$(git show "$GITHUB_SHA:Dockerfile" 2>/dev/null | sha256sum) || fail app-source
entrypoint=$(git show "$GITHUB_SHA:src/server.js" 2>/dev/null | sha256sum) || fail app-source
loader=$(git show "$GITHUB_SHA:src/rtc-runtime.js" 2>/dev/null | sha256sum) || fail app-source
remote=$(<scripts/qualify-production-rtc-remote.sh)
# Quote the trusted script for the remote login shell. The arguments are hex.
remote=${remote//\'/\'\\\'\'}
timeout -k 5s 20s "${ssh_command[@]}" true </dev/null >/dev/null 2>&1 || fail ssh-preflight
status=0
timeout -k 10s 38m "${ssh_command[@]}" \
  "timeout -k 10s 35m env -u BASH_ENV bash --noprofile --norc -c '$remote' -- $GITHUB_SHA ${archive%% *} ${entrypoint%% *} ${loader%% *} ${dockerfile%% *}" \
  <"$work/source.tar" 2>/dev/null | head -c 257 >"$work/receipt" || status=$?
case "$status" in
  0) ;;
  40) fail docker-target ;;
  41) fail production-rtc-off ;;
  42) fail archive-or-recipe ;;
  43) fail bootstrap-or-sdk ;;
  44) fail native-build ;;
  45) fail app-positive ;;
  46) fail app-wrong-digest ;;
  47) fail private-receipt ;;
  48) fail acquisition-prerequisites ;;
  49) fail candidate-app-build ;;
  124|137) fail timeout ;;
  *) fail remote-command ;;
esac
receipt=$(<"$work/receipt")
[[ $receipt =~ ^rtc-qualified-v1\ ([0-9a-f]{64})$ && $(wc -c <"$work/receipt") -eq 82 ]] || fail invalid-receipt
printf 'RTC bundle qualified for %s with runtime.json SHA-256 %s (activation pending).\n' "$GITHUB_SHA" "${BASH_REMATCH[1]}"
