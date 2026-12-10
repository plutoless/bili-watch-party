#!/usr/bin/env bash
# Invoke only inside the job's disposable mount, network and PID namespaces.
set -euo pipefail
umask 077
[[ $(uname -sm) == 'Linux x86_64' && $(readlink /proc/self/ns/net) != "$OUTER_NET_NS" ]]
mount --make-rprivate /
export PATH="$ENGINE_BIN:$PATH"
[[ $(command -v dockerd) == "$ENGINE_BIN/dockerd" && $(command -v containerd) == "$ENGINE_BIN/containerd" ]]
# Preserve the verified plugin before hiding the runner temporary directories.
exec 8<"$COMPOSE_PLUGIN"
mount -t tmpfs tmpfs /run
mount -t tmpfs -o mode=0700 tmpfs /root
mount -t tmpfs tmpfs /tmp
work=$(mktemp -d)
cd "$work"
ip link set lo up
printf '%s\n' '127.0.0.1 localhost ghcr.io' >hosts
mount --bind hosts /etc/hosts
mkdir -p /run/sshd /root/.ssh /root/.local/lib/bili-watch-party /root/.config/bili-watch-party/rtc-pair-approvals /root/.local/share/bili-watch-party-deploy
cp "$SOURCE"/scripts/rtc_pair_{host,recovery,transport}.py /root/.local/lib/bili-watch-party/
cp "$SOURCE/test/rtc-pair-rehearsal-host.py" /root/.local/lib/bili-watch-party/
mkdir -p /root/.docker/cli-plugins
install -m 755 /proc/self/fd/8 /root/.docker/cli-plugins/docker-compose
exec 8<&-
docker compose version --short | grep -Ex 'v?2\.40\.3\+ds2-0ubuntu2'
echo '{"features":{"containerd-snapshotter":true}}' >daemon.json
dockerd --config-file "$work/daemon.json" --data-root "$work/docker" --iptables=false --bridge=none --ip-forward=false --ip-masq=false --insecure-registry ghcr.io >docker.log 2>&1 &
for _ in {1..60}; do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker version --format '{{.Server.Os}}/{{.Server.Arch}}' | grep -Fx linux/amd64
docker info --format 'Rehearsal daemon {{.ID}} store {{.Driver}} {{json .DriverStatus}}'
docker info --format '{{.Driver}}|{{range .DriverStatus}}{{if eq (index . 0) "driver-type"}}{{index . 1}}{{end}}{{end}}' | grep -Fx 'overlayfs|io.containerd.snapshotter.v1'
docker version --format 'Rehearsal engine {{.Server.Version}}' | grep -Fx 'Rehearsal engine 29.7.2'
ssh-keygen -q -t ed25519 -N '' -f host
ssh-keygen -q -t ed25519 -N '' -f user
cp user.pub /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys
printf '[127.0.0.1]:2222 %s\n' "$(cat host.pub)" >known
mkdir shims
cp "$SOURCE/test/rtc-hosted/docker-fault.py" shims/docker
chmod 700 shims/docker
command -v docker >docker-path
cat >fixed-command <<'COMMAND'
#!/bin/sh
[ "$SSH_ORIGINAL_COMMAND" = 'python3 -I "$HOME/.local/lib/bili-watch-party/rtc_pair_host.py"' ] || exit 64
export PATH="$(dirname "$0")/shims:$PATH"
exec python3 -I "$HOME/.local/lib/bili-watch-party/rtc-pair-rehearsal-host.py"
COMMAND
chmod 700 fixed-command
cat >sshd.conf <<CONFIG
ListenAddress 127.0.0.1
Port 2222
HostKey $work/host
UsePAM yes
PermitRootLogin prohibit-password
PasswordAuthentication no
KbdInteractiveAuthentication no
DisableForwarding yes
ForceCommand $work/fixed-command
CONFIG
/usr/sbin/sshd -f "$work/sshd.conf"
gcc -static -Os "$SOURCE/test/rtc-hosted/node.c" -o node
trap 'if [[ -f image-inspect-error ]]; then cat image-inspect-error >&2; fi' EXIT
PYTHONPATH="$SOURCE/scripts" python3 -B "$SOURCE/test/rtc-hosted/rehearse.py"
