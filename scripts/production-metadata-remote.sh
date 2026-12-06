#!/usr/bin/env bash
# Runs from stdin on the deployment host.
set +x
set -euo pipefail
export LC_ALL=C
exec 2>/dev/null
printf '%s\n' metadata-entry-v1

# The runner maps the first failing phase to a fixed public code.
phase=30
trap 'exit "$phase"' ERR

# Coordinate with the release writer through the existing lock, opened read-only.
lock="$HOME/.local/share/bili-watch-party-deploy/deploy.lock"
[[ -f $lock && ! -L $lock && -O $lock ]]
exec 9<"$lock"
flock -sn 9

phase=31
project_file="$HOME/.config/bili-watch-party/compose-project"
[[ -f $project_file && ! -L $project_file ]]
(( $(stat -c %s -- "$project_file") <= 128 ))
project=$(<"$project_file")
[[ $project =~ ^[a-z0-9][a-z0-9_-]*$ ]]

container() {
  local id
  id=$(docker ps -q --no-trunc --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$1") &&
    [[ $id =~ ^[0-9a-f]{64}$ ]] && printf '%s\n' "$id"
}

identity() {
  docker container inspect --format '{{if eq .State.Status "running"}}{{.Image}} {{if .State.Health}}{{.State.Health.Status}}{{else}}no-check-configured{{end}}{{end}}' "$1"
}

phase=32
app=$(container app)
caddy=$(container caddy)
app_identity=$(identity "$app")
caddy_identity=$(identity "$caddy")
[[ $app_identity =~ ^sha256:[0-9a-f]{64}\ healthy$ &&
   $caddy_identity =~ ^sha256:[0-9a-f]{64}\ (healthy|no-check-configured)$ ]]
app_image=${app_identity%% *}
caddy_image=${caddy_identity%% *}
caddy_health=${caddy_identity#* }
release=$(docker exec "$app" /usr/bin/printenv RELEASE_SHA)
[[ $release =~ ^[0-9a-f]{40}$ ]]
host_platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}' || :)
image_platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$app_image" || :)

# Run a fixed probe as the image user with a clean environment. Hash only the
# named loader source and emit a comparison status. The loader is never run.
phase=33
abi=$(docker exec "$app" /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin LC_ALL=C /usr/local/bin/node -e '
  const { spawnSync } = require("node:child_process");
  const fs = require("node:fs");
  const { createHash } = require("node:crypto");

  function output(file, ...args) {
    const result = spawnSync(file, args, { encoding: "utf8", timeout: 2000, maxBuffer: 65536 });
    return result.status === 0 ? result.stdout : "";
  }

  function loaderIdentity() {
    let fd;
    try {
      fd = fs.openSync("/app/src/rtc-runtime.js", fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 65536) return "unknown";
      const bytes = Buffer.alloc(65537);
      const read = fs.readSync(fd, bytes);
      if (read !== stat.size) return "unknown";
      const hash = createHash("sha256").update(bytes.subarray(0, read)).digest("hex");
      if (hash === "4a0b4fcf3248b9a83ae913c679dc782745623757322ae1681f8b0373a7c490ef") return "exact-reviewed-bytes";
      if (hash === "4a60e4c57d216eec03d9b9426f8ddb1ccd428c8d0a307e6fe8e00765dcd457ef") return "released-predecessor";
      return "other";
    } catch {
      return "unknown";
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  const libraries = output("/sbin/ldconfig", "-p");
  const sonames = ["libavformat.so.59", "libavcodec.so.59", "libavutil.so.57", "libswresample.so.4"];
  const cache = new Set(libraries.split("\n").map(line => line.trim().split(/\s/, 1)[0]));
  console.log(JSON.stringify({
    app_node_platform: process.platform + "/" + process.arch,
    app_uid: String(process.getuid()),
    node: process.version,
    node_modules_abi: process.versions.modules,
    napi: process.versions.napi,
    glibc: output("/usr/bin/getconf", "GNU_LIBC_VERSION").match(/^glibc ([0-9.]+)$/m)?.[1],
    ffmpeg: output("/usr/bin/ffmpeg", "-version").match(/^ffmpeg version ([0-9.+a-z-]+) /)?.[1],
    ffprobe: output("/usr/bin/ffprobe", "-version").match(/^ffprobe version ([0-9.+a-z-]+) /)?.[1],
    libav_sonames: libraries ? Object.fromEntries(sonames.map(name => [name, cache.has(name)])) : null,
    item114_app_loader: loaderIdentity()
  }));
')

# Confirm that the sampled containers are still current and available.
phase=32
[[ $(container app) == "$app" && $(container caddy) == "$caddy" &&
   $(identity "$app") == "$app_identity" && $(identity "$caddy") == "$caddy_identity" ]]

phase=34
printf '%s\n' "$abi" | jq -ce --arg host "$host_platform" --arg platform "$image_platform" \
  --arg app "$app_image" --arg caddy "$caddy_image" --arg health "$caddy_health" --arg release "$release" '
    {
      docker_host: $host, app_image_platform: $platform, app_image: $app, caddy_image: $caddy,
      caddy_health: $health, release: $release,
      app_node_platform, app_uid, node, node_modules_abi, napi, glibc, ffmpeg, ffprobe, libav_sonames,
      item114_app_loader
    }'
