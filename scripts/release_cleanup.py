"""Retire verified release inputs while holding the production deployment lock."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys


PROJECT = "ghcr.io/plutoless/bili-watch-party"
PREFIX = "com.docker.compose."
SHA = r"[0-9a-f]{40}"
SHA256_HEX = r"[0-9a-f]{64}"
DIGEST = "sha256:" + SHA256_HEX
REFERENCE_HASH = re.compile(rf"(?<![0-9a-f])(?:{SHA256_HEX}|{SHA})(?![0-9a-f])")
ATTEMPT = re.compile(SHA + r"\.[A-Za-z0-9]{8}")
INVENTORY = ".release-inventory.json"
# Unmarked historical archives predate the React build inputs.
HISTORICAL_ARCHIVE_PATHS = ["Dockerfile", ".dockerignore", "compose.yaml", "compose.release.yaml", "compose.rtc.yaml",
            "compose.rtc.registry.yaml", "compose.rtc.release.yaml", "compose.rtc.rollback.yaml", "Caddyfile",
            "package.json", "package-lock.json", "src", "public", "native/opening/startup-profile.mjs",
            "scripts/deploy-backend.sh", "scripts/deploy-rtc-gate.sh", "scripts/release_space.py", "scripts/release_cleanup.py", "scripts/release-compose.sh"]


def git_inventory(repo, sha, paths=HISTORICAL_ARCHIVE_PATHS):
    if not re.fullmatch(SHA, sha):
        raise ValueError("Invalid release revision")
    rows = subprocess.check_output(["git", "-C", repo, "ls-tree", "-rz", sha, "--", *paths])
    result = {}
    for row in rows.split(b"\0")[:-1]:
        meta, name = row.decode().split("\t", 1)
        mode, kind, blob = meta.split()
        if kind != "blob" or mode not in ("100644", "100755"):
            raise ValueError("Unsupported archive member")
        result[name] = blob
    return result


def docker(*args, env=None):
    # All selectors, inspect outputs and Compose environment values stay local.
    return subprocess.check_output(["docker", "--host", "unix:///var/run/docker.sock", *args],
                                   text=True, stderr=subprocess.DEVNULL, env=env).strip()


def regular(path):
    info = path.lstat()
    return stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1


def strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, list):
        for item in value:
            yield from strings(item)
    elif isinstance(value, dict):
        for item in value.values():
            yield from strings(item)


def record(path):
    if path.resolve() != path or not regular(path):
        raise ValueError("Untrusted reference record")
    raw = path.read_bytes()
    if re.fullmatch("[a-f0-9]{64}", path.name) and hashlib.sha256(raw).hexdigest() != path.name:
        raise ValueError("Changed approval record")
    return json.loads(raw)


def approvals(config, root, container_ids):
    refs = set()
    journal = root / "rtc-pair.json"
    generation = None
    if os.path.lexists(journal):
        state = record(journal)
        if not {"prior", "candidate", "generation", "phase"} <= state.keys():
            raise ValueError("Incomplete writer journal")
        generation = state["generation"]
        refs.update(strings(state))
    legacy = config / "rtc-release.json"
    if os.path.lexists(legacy):
        state = record(legacy)
        if not (state.get("release") and state.get("rollback", {}).get("directory")):
            raise ValueError("Incomplete release approval")
        refs.update(strings(state))
    for folder in [config / "rtc-pair-approvals", config / "rtc-cache-approvals", *config.glob("direct-*")]:
        if not os.path.lexists(folder):
            continue
        if folder.resolve() != folder or not folder.is_dir():
            raise ValueError("Untrusted approval directory")
        records = {p.name: record(p) for p in folder.iterdir() if re.fullmatch("[0-9a-f]{64}", p.name)}
        selected = set()
        for key in ("active", "writer-window"):
            selector = folder / key
            if os.path.lexists(selector):
                value = record(selector)
                pin = value["generation"] if key == "writer-window" else value
                if pin not in records:
                    raise ValueError("Missing approved generation")
                if not folder.name.startswith("direct-"):
                    selected.add(pin)
        used = set()
        obsolete = set()
        for pin, plan in records.items():
            if "serviceIds" not in plan:
                continue
            ids = plan["serviceIds"]
            if len(ids) != 2 or not all(re.fullmatch("[0-9a-f]{64}", cid) for cid in ids):
                raise ValueError("Incomplete predecessor identity")
            proof = plan.get("qualification", plan)
            pins = {proof["published"], proof["qualified"]}
            if not pins <= records.keys():
                raise ValueError("Missing qualification records")
            # Writer/cache admission requires these exact container IDs. Even after a
            # partial cutover, the journal generation still protects both sides.
            if pin == generation or pin in selected or set(ids) <= container_ids:
                refs.update(strings(plan))
                used.update(pins)
            else:
                obsolete.update(pins)
        for pin, value in records.items():
            if "serviceIds" not in value and (pin in used or pin not in obsolete):
                refs.update(strings(value))
    for folder in root.glob("rtc-qualification.*"):
        path = folder / "qualified.json"
        if os.path.lexists(path):
            refs.update(strings(record(path)))
    return refs


def services(project, config, refs):
    ids = docker("ps", "-aq", "--no-trunc").split()
    containers = json.loads(docker("inspect", *ids)) if ids else []
    healthy = {}
    for item in containers:
        settings = item["Config"]
        labels = settings["Labels"] or {}
        refs.update((item["Image"], settings["Image"]))
        refs.update(m["Source"] for m in item["Mounts"] if m.get("Source"))
        wd = labels.get(PREFIX + "project.working_dir")
        files = labels.get(PREFIX + "project.config_files", "").split(",")
        refs.update(files)
        refs.update(labels.get(PREFIX + "project.environment_file", "").split(","))
        if wd:
            refs.add(wd)
        if labels.get(PREFIX + "project") != project:
            continue
        if not wd and item.get("HostConfig", {}).get("NetworkMode") == "host" and not any(files):
            continue  # Non-Compose preview. Its image and mounts are already retained.
        if not wd or not all(Path(f).is_absolute() and Path(f).is_file() for f in files):
            raise ValueError("Unknown serving Compose inputs")
        service = labels[PREFIX + "service"]
        if item["State"]["Status"] == "running" and (service != "app" or item["State"]["Health"]["Status"] == "healthy"):
            if service in healthy:
                raise ValueError("Ambiguous serving containers")
            healthy[service] = item["Id"]
        if service != "app":
            continue
        # Re-render the running config as well as protecting the actual container image.
        allowed = {"PUBLIC_ORIGIN", "WEB_ORIGIN", "RELEASE_SHA", "BILI_RTC_RUNTIME_SHA256", "AGORA_APP_ID",
                   "AGORA_APP_CERTIFICATE", "MEDIA_ORIGIN", "BILI_RTC_BUNDLE_HOST_DIR"}
        env = {k: v for k, v in (entry.split("=", 1) for entry in settings["Env"]) if k in allowed}
        for mount in item["Mounts"]:
            if mount["Destination"] == "/opt/bili-rtc" and mount["Type"] == "bind":
                env["BILI_RTC_BUNDLE_HOST_DIR"] = mount["Source"]
        env.update(PATH=os.environ["PATH"], HOME=str(config.parent.parent), COMPOSE_PROJECT_NAME=project,
                   BILI_RTC_APP_IMAGE=settings["Image"])
        args = ["compose", "--project-name", project, "--project-directory", wd, "--env-file", str(config / "compose.env")]
        retained = config.parent.parent / ".local/share/bili-watch-party-deploy/r2-config" / (Path(wd).name + ".env")
        if retained.exists():
            args.extend(["--env-file", str(retained)])
        for file in files:
            args.extend(["-f", file])
        rendered = docker(*args, "config", "--images", env=env).split()
        if not rendered:
            raise ValueError("Unknown serving image references")
        refs.update(rendered)
        if ATTEMPT.fullmatch(Path(wd).name):
            refs.add(project + "-app:" + Path(wd).name[:40])
    if set(healthy) != {"app", "caddy"}:
        raise ValueError("Serving pair is not healthy")
    return healthy, set(ids)


def protected(path, refs):
    return any(value.startswith("/") and (path == Path(value) or path in Path(value).parents or
               Path(value) in path.parents) for value in refs)


def host_mounts():
    # Path.is_mount cannot detect a same-filesystem bind mount on Linux.
    mounts = Path("/proc/self/mountinfo")
    if not mounts.exists():
        return set()
    return {Path(re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), row.split()[4]))
            for row in mounts.read_text().splitlines()}


def retire_directory(path, refs, history, mounts):
    if not ATTEMPT.fullmatch(path.name) or path.name[:40] in refs or protected(path, refs):
        return False
    if path.is_symlink() or not path.is_dir() or path.stat().st_uid != os.geteuid() or any(
            mount == path or path in mount.parents for mount in mounts):
        return False
    marker = path / INVENTORY
    if marker.is_file() and regular(marker):
        try:
            manifest = json.loads(marker.read_bytes())
        except ValueError:
            return False
    elif history:
        try:
            manifest = git_inventory(history, path.name[:40])
        except subprocess.CalledProcessError:
            return False
    else:
        return False
    if not isinstance(manifest, dict) or "Caddyfile" not in manifest:
        return False
    dirs = {parent for name in manifest for parent in Path(name).parents}
    entries = sorted(path.rglob("*"), key=lambda p: len(p.parts), reverse=True)
    for entry in entries:
        relative = entry.relative_to(path)
        if entry.is_symlink() or entry.is_mount() or entry.stat().st_uid != os.geteuid():
            return False
        if entry.is_dir() and relative in dirs:
            continue
        if not regular(entry):
            return False
        if entry == marker:
            continue
        if str(relative) not in manifest and str(relative) not in (".ci-r2", "compose.image.yaml"):
            return False
        data = entry.read_bytes()
        if str(relative) == ".ci-r2" and data == b"":
            continue
        if str(relative) == "compose.image.yaml" and re.fullmatch(
                rb"services:\n  app:\n    image: ghcr\.io/plutoless/bili-watch-party@sha256:[a-f0-9]{64}\n", data):
            continue
        blob = hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest()
        if manifest.get(str(relative)) != blob:
            return False
    for entry in entries:
        if entry != marker:
            entry.rmdir() if entry.is_dir() else entry.unlink()
    marker.unlink(missing_ok=True)
    path.rmdir()
    return True


def unused_image_name(project, image, protected_refs):
    tags, digests = image["RepoTags"] or [], image["RepoDigests"] or []
    if len(tags) > 1 or len(digests) > 1 or not re.fullmatch(DIGEST, image["Id"]):
        return None
    config = image["Config"]
    revisions = [entry[len("RELEASE_SHA="):] for entry in config.get("Env") or [] if entry.startswith("RELEASE_SHA=")]
    if len(revisions) != 1 or not re.fullmatch(SHA, revisions[0]):
        return None
    revision = revisions[0]
    if protected_refs.intersection([revision, image["Id"].split(":")[1], *tags, *digests]):
        return None

    if digests:
        repo, _, digest = digests[0].partition("@")
        if not re.fullmatch(DIGEST, digest) or digest.split(":")[1] in protected_refs:
            return None
        if repo == PROJECT and (not tags or tags == digests):
            return digests[0]
        if repo != project + "-app":
            return None

    labels = config.get("Labels") or {}
    if (tags == [project + "-app:" + revision] and labels.get(PREFIX + "project") == project
            and labels.get(PREFIX + "service") == "app"):
        return tags[0]
    return None


def retire_images(project, refs):
    ids = set(docker("image", "ls", "-aq", "--no-trunc").split())
    images = json.loads(docker("image", "inspect", *sorted(ids))) if ids else []
    # Receipts and container records can carry a bare hash or embed it in a path or image reference.
    protected_refs = refs | {value for ref in refs for value in REFERENCE_HASH.findall(ref)}
    removed = 0
    for image in images:
        name = unused_image_name(project, image, protected_refs)
        if name is None:
            continue
        # Check the name still resolves to the same exclusively owned image before removing it.
        current = json.loads(docker("image", "inspect", name))
        if (len(current) != 1 or current[0]["Id"] != image["Id"]
                or unused_image_name(project, current[0], protected_refs) != name):
            continue
        docker("image", "rm", "--no-prune", name)
        removed += 1
    return removed, len(images) - removed


def retire_pull_configs(config, refs, mounts):
    removed = 0
    for path in config.glob(".rtc-ghcr.????????"):
        if (path.resolve() != path or not path.is_dir() or path.stat().st_uid != os.geteuid() or
                stat.S_IMODE(path.stat().st_mode) != 0o700 or protected(path, refs) or
                any(path == m or path in m.parents for m in mounts)):
            continue
        files = list(path.iterdir())
        if files:
            auth = path / "config.json"
            if files != [auth] or not regular(auth) or stat.S_IMODE(auth.stat().st_mode) != 0o600:
                continue
            try:
                contents = json.loads(auth.read_bytes())
                if set(contents) != {"auths"} or set(contents["auths"]) != {"ghcr.io"}:
                    continue
            except (ValueError, TypeError):
                continue
            auth.unlink()
        path.rmdir()
        removed += 1
    return removed


def retire_build_cache(config, project, refs):
    # Historical builds used the local engine's default builder. A Docker "private" cache
    # flag alone does not establish which project owned the build.
    try:
        rows = docker("buildx", "du", "--builder", "default", "--format=json").splitlines()
        records = [json.loads(row) for row in rows]
    except (ValueError, subprocess.CalledProcessError):
        return 0, -1  # Older daemons may not expose a machine-readable cache inventory.
    ownership = config / "retired-cache.json"
    if not os.path.lexists(ownership):
        return 0, len(records)
    proof = record(ownership)
    if (stat.S_IMODE(ownership.stat().st_mode) != 0o600 or proof.get("project") != project or
            proof.get("daemon") != docker("info", "--format", "{{.ID}}") or
            not isinstance(proof.get("records"), dict)):
        return 0, len(records)
    removed = 0
    for row in records:
        key = row["ID"]
        owner = proof["records"].get(key, {})
        if (not re.fullmatch("[a-z0-9]{16,64}", key) or not re.fullmatch(SHA, owner.get("release", "")) or
                owner["release"] in refs or key in refs or owner.get("createdAt") != row["CreatedAt"] or
                row["Reclaimable"] is not True or row["Shared"] is not False or row["Mutable"] is not False):
            continue
        match = "id~=^" + key + "$"
        docker("buildx", "prune", "--builder", "default", "--force", "--filter", match,
               '--filter', 'private=""', '--filter', 'immutable=""')
        if not docker("buildx", "du", "--builder", "default", "--filter", match, "--format=json"):
            removed += 1
    return removed, len(records) - removed


def run(home, history=None, expected=None):
    root = home / ".local/share/bili-watch-party-deploy"
    config = home / ".config/bili-watch-party"
    for path in (root, config, root / "releases"):
        if path.resolve() != path or path.stat().st_uid != os.geteuid() or stat.S_IMODE(path.stat().st_mode) != 0o700:
            raise ValueError("Untrusted deployment directories")
    project = (config / "compose-project").read_text().strip()
    if not re.fullmatch("[a-z0-9][a-z0-9_-]*", project):
        raise ValueError("Invalid deployment project")
    lock = os.open(root / "deploy.lock", os.O_NOFOLLOW | os.O_RDWR | os.O_CREAT, 0o600)
    with os.fdopen(lock, "r+") as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        try:
            refs = set()
            healthy, ids = services(project, config, refs)
            refs.update(approvals(config, root, ids))
        except (ValueError, OSError, KeyError, subprocess.SubprocessError):
            # A healthy forward release can coexist with retained inputs from an older format.
            print("Cleanup skipped: deployment references or serving health unconfirmed.")
            return False
        if expected and docker("exec", healthy["app"], "printenv", "RELEASE_SHA") != expected:
            raise ValueError("Serving revision changed")
        before = shutil.disk_usage("/").free
        deploy_before = shutil.disk_usage(root).free
        print(f"Before cleanup: root_available={before} deployment_available={deploy_before}", flush=True)
        removed = skipped = 0
        mounts = host_mounts()
        for path in sorted((root / "releases").iterdir()):
            if retire_directory(path, refs, history, mounts):
                removed += 1
            else:
                skipped += 1
        images, kept_images = retire_images(project, refs)
        cache, kept_cache = retire_build_cache(config, project, refs)
        scratch = 0
        for path in root.glob(".rtc-archive.????????"):
            if path not in mounts and regular(path) and stat.S_IMODE(path.stat().st_mode) == 0o600 and not protected(path, refs):
                path.unlink()
                scratch += 1
        pull_configs = retire_pull_configs(config, refs, mounts)
        after = shutil.disk_usage("/").free
        deploy_after = shutil.disk_usage(root).free
        print(f"After cleanup: root_available={after} deployment_available={deploy_after} net_root_bytes={after-before}")
        print(f"Removed release directories={removed} image references={images} temporary archives={scratch} pull configs={pull_configs}. "
              f"Skipped directories={skipped} images={kept_images}. Cache records removed={cache} "
              f"skipped={kept_cache if kept_cache >= 0 else 'inventory unavailable'}. "
              "Retained configuration, evidence, volumes and shared build cache.")
        if services(project, config, set())[0] != healthy:
            raise ValueError("Serving pair changed during cleanup")
        print("Post-cleanup service health: same running Caddy and healthy App.")
        return dict(rootBefore=before, rootAfter=after, deploymentBefore=deploy_before, deploymentAfter=deploy_after,
                    directoriesRemoved=removed, imagesRemoved=images, archivesRemoved=scratch, pullConfigsRemoved=pull_configs,
                    directoriesSkipped=skipped, imagesSkipped=kept_images, cacheRemoved=cache, cacheSkipped=kept_cache)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--history", type=Path, help="Trusted local repository containing historical release commits")
    parser.add_argument("--inventory", metavar="SHA", help="Write the CI archive inventory for one release")
    parser.add_argument("--archive-paths", nargs="+", default=HISTORICAL_ARCHIVE_PATHS,
                        help="Git paths passed to the release archive command")
    parser.add_argument("--expected-release", metavar="SHA")
    args = parser.parse_args()
    try:
        if args.inventory:
            print(json.dumps(git_inventory(".", args.inventory, args.archive_paths), separators=(",", ":")))
        else:
            if not args.expected_release or not re.fullmatch(SHA, args.expected_release):
                parser.error("--expected-release requires the healthy deployed SHA")
            if not run(Path.home(), args.history, args.expected_release):
                raise SystemExit(2)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        sys.exit("Cleanup incomplete: " + type(error).__name__)
