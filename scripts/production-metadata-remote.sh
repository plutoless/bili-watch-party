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

phase=34
host_platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}' || :)

# Match Compose ps without reading private Compose inputs or accepting one-offs.
snapshot() {
  local ids raw
  local format='{{.Image}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}no-check-configured{{end}}'
  local pattern='^(sha256:[0-9a-f]{64}) ([a-z]+) (healthy|starting|unhealthy|no-check-configured)'
  if [[ $1 == app ]]; then
    format+=' {{.State.StartedAt}}'
    pattern+=' [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})'
  fi
  snapshot_id='' snapshot_identity='' snapshot_image=''
  snapshot_inspect=not-checked
  if ! ids=$(docker ps -q --no-trunc --filter "label=com.docker.compose.project=$project" \
      --filter "label=com.docker.compose.service=$1" --filter label=com.docker.compose.config-hash \
      --filter label=com.docker.compose.oneoff=False); then
    snapshot_lookup=unavailable
  elif [[ -z $ids ]]; then
    snapshot_lookup=missing
  elif [[ $ids == *$'\n'* ]]; then
    snapshot_lookup=multiple
  elif [[ ! $ids =~ ^[0-9a-f]{64}$ ]]; then
    snapshot_lookup=invalid
  else
    snapshot_lookup=found snapshot_id=$ids
    if ! raw=$(docker container inspect --format "$format" "$ids"); then
      snapshot_inspect=unavailable
    elif [[ ! $raw =~ $pattern$ || ($1 == app && $raw == *" 0001-"*) ]]; then
      snapshot_inspect=invalid
    else
      snapshot_identity=$raw snapshot_image=${BASH_REMATCH[1]}
      snapshot_inspect=${BASH_REMATCH[3]}
      if [[ ${BASH_REMATCH[2]} != running ]]; then snapshot_inspect=not-running; fi
    fi
  fi
}

recheck() {
  if [[ -z $2 ]]; then
    printf 'not-checked\n'
    return
  fi
  snapshot "$1"
  if [[ -z $snapshot_id ]]; then
    printf 'unverified\n'
  elif [[ $snapshot_id != "$2" ]]; then
    printf 'changed\n'
  elif [[ -z $3 || -z $snapshot_identity ]]; then
    printf 'unverified\n'
  elif [[ $snapshot_identity != "$3" ]]; then
    printf 'changed\n'
  else
    printf 'unchanged\n'
  fi
}

read_release() {
  if ! observed_release=$(docker exec "$1" /usr/bin/printenv RELEASE_SHA); then
    marker_status=unavailable
  elif [[ ! $observed_release =~ ^[0-9a-f]{40}$ ]]; then
    marker_status=invalid
  else
    marker_status=valid
  fi
}

snapshot app
app=$snapshot_id app_identity=$snapshot_identity app_image=$snapshot_image
app_lookup=$snapshot_lookup app_inspect=$snapshot_inspect
snapshot caddy
caddy=$snapshot_id caddy_identity=$snapshot_identity caddy_image=$snapshot_image
caddy_lookup=$snapshot_lookup caddy_inspect=$snapshot_inspect

release_marker=not-checked release='' image_platform=''
if [[ $app_inspect == healthy ]]; then
  read_release "$app"
  release_marker=$marker_status
  if [[ $marker_status == valid ]]; then
    release=$observed_release
    image_platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$app_image" || :)
  fi
fi

# Run a fixed probe as the image user with a clean environment. Hash only the
# named loader source and emit a comparison status. The loader is never run.
read_abi() {
  docker exec "$1" /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin LC_ALL=C /usr/local/bin/node -e '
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
'
}

abi='{}' abi_probe=not-checked
if [[ $release_marker == valid ]]; then
  if abi=$(read_abi "$app" | head -c 4097 | jq -Rces '
    select(utf8bytelength <= 4096) | fromjson | select(type == "object") | {
      app_node_platform, app_uid, node, node_modules_abi, napi, glibc, ffmpeg, ffprobe, libav_sonames,
      item114_app_loader
    }'); then
    abi_probe=sampled
  else
    abi='{}' abi_probe=failed
  fi
fi

# The App identity and start generation must still match after all other reads.
caddy_recheck=$(recheck caddy "$caddy" "$caddy_identity")
release_recheck=not-checked
if [[ $release_marker == valid ]]; then
  read_release "$app"
  if [[ $marker_status != valid ]]; then
    release_recheck=unverified
  elif [[ $observed_release != "$release" ]]; then
    release_recheck=changed
  else
    release_recheck=unchanged
  fi
fi
app_recheck=$(recheck app "$app" "$app_identity")
if [[ $app_recheck != unchanged || $release_recheck != unchanged ]]; then
  release='' app_image='' image_platform='' abi='{}'
  if [[ $abi_probe == sampled ]]; then abi_probe=withheld; fi
fi
if [[ $caddy_recheck != unchanged || ($caddy_inspect != healthy && $caddy_inspect != no-check-configured) ]]; then
  caddy_image=''
fi

phase=34
printf '%s\n' "$abi" | jq -c --arg host "$host_platform" --arg platform "$image_platform" \
  --arg app "$app_image" --arg caddy "$caddy_image" --arg release "$release" \
  --arg app_lookup "$app_lookup" --arg caddy_lookup "$caddy_lookup" \
  --arg app_inspect "$app_inspect" --arg caddy_inspect "$caddy_inspect" \
  --arg app_recheck "$app_recheck" --arg caddy_recheck "$caddy_recheck" \
  --arg release_marker "$release_marker" --arg release_recheck "$release_recheck" \
  --arg abi_probe "$abi_probe" '
    {
      docker_host: $host, app_image_platform: $platform, app_image: $app, caddy_image: $caddy,
      release: $release,
      app_lookup: $app_lookup, caddy_lookup: $caddy_lookup,
      app_inspect: $app_inspect, caddy_inspect: $caddy_inspect,
      app_recheck: $app_recheck, caddy_recheck: $caddy_recheck,
      release_marker: $release_marker, release_recheck: $release_recheck, abi_probe: $abi_probe
    } + .'
