"""Capture the serving RTC-on Compose pair for a direct release, entirely on the deploy host."""
import json
from pathlib import Path
import re
import subprocess

import rtc_pair_recovery as pair
from rtc_cache_host import verify_prior
from rtc_trial_receipt import write_private_bytes


COMPOSE_FILES = ("compose.yaml", "compose.release.yaml", "compose.rtc.registry.yaml", "compose.rtc.release.yaml")
ENV_KEYS = ("PUBLIC_ORIGIN", "WEB_ORIGIN", "MEDIA_ORIGIN", "R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID",
            "R2_SECRET_ACCESS_KEY", "ENDED_ROOM_RETENTION_HOURS", "AGORA_APP_ID", "AGORA_APP_CERTIFICATE",
            "BILI_RTC_RUNTIME_SHA256", "RELEASE_SHA")


def capture(root, config, directory, docker, web, expected_web, source_hashes):
    """Return cache admission fields; only the private local snapshot contains signer values."""
    pair.private(directory, 0o700)
    project = (config / "compose-project").read_text().strip()
    pair.require(re.fullmatch("[a-z0-9][a-z0-9_-]*", project), "Invalid deployment project")
    host = pair.ComposePair(project, docker, intent={})
    with pair.locked(root) as (journal, _):
        pair.require(not journal.exists() and web.observe() == expected_web, "Active release or alias drift")
        inventory = host.inventory()
        previews = [item for item in inventory.values() if item["HostConfig"]["NetworkMode"] == "host"]
        pair.require(len(previews) == 1, "Unexpected preview inventory")
        preview, = previews
        pin = {"id": preview["Id"], "identity": host.preview_pin(preview)}
        host.intent = {"preview": pin}
        app, caddy = host.original_services(inventory, healthy=True)
        labels = [item["Config"]["Labels"] for item in (app, caddy)]
        wd = Path(labels[0][pair.PREFIX + "project.working_dir"])
        pair.require(wd == wd.resolve() and wd.parent == root / "releases", "Foreign working directory")
        files = [wd / name for name in COMPOSE_FILES]
        pair.require(set(source_hashes) == set(COMPOSE_FILES) and all(
            f == f.resolve() and pair.digest(f.read_bytes()) == source_hashes[f.name] for f in files),
            "Predecessor Compose source changed")
        pair.require(all(label[pair.PREFIX + "project.working_dir"] == str(wd) and
                         label[pair.PREFIX + "project.config_files"].split(",") == list(map(str, files))
                         for label in labels), "Different Compose provenance")
        live_env = dict(value.split("=", 1) for value in app["Config"]["Env"])
        pair.require(live_env["RELEASE_SHA"] == expected_web["release"], "Unpaired predecessor")
        env = {key: live_env[key] for key in ENV_KEYS if key in live_env}
        env.update(PATH="/usr/bin:/bin", HOME=str(Path.home()), COMPOSE_PROJECT_NAME=project,
                   BILI_RTC_APP_IMAGE=app["Config"]["Image"])
        for item, key in ((app, "WATCH_DATA_VOLUME"), (caddy, "WATCH_TLS_VOLUME")):
            volume, = [m["Name"] for m in item["Mounts"] if m["Destination"] == "/data" and m["Type"] == "volume"]
            env[key] = volume
        envfile = config / "compose.env"
        pair.private(envfile, 0o600)
        args = [*docker, "compose", "--project-name", project, "--project-directory", str(wd)]
        source = [*args, "--env-file", str(envfile)]
        for f in files:
            source.extend(["-f", str(f)])
        raw = subprocess.run([*source, "config", "--format", "json"], env=env, cwd=wd,
                             capture_output=True, check=True).stdout
        path = directory / "predecessor.json"
        write_private_bytes(path, raw)
        try:
            rendered = host.run(*args[len(docker):], "-f", str(path), "config", "--format", "json")
            snapshot = dict(path=str(path), sha256=pair.digest(raw), effective=pair.digest(rendered))
            host.snapshots = [(str(wd), snapshot)]
            prior = host.identify({"app": [app], "caddy": [caddy]}, None)
            host.rollback_command(prior, snapshot)
            volumes = {}
            for service in ("app", "caddy"):
                for _, kind, name, _ in prior[service]["mounts"]:
                    if kind == "volume" and name not in volumes:
                        record, = json.loads(host.run("volume", "inspect", name))
                        pair.require(record["Name"] == name, "Unexpected volume")
                        volumes[name] = pair.digest(json.dumps(record, sort_keys=True).encode())
            result = dict(prior=prior, snapshot=snapshot, preview=pin, store=host.placement_store(prior["daemon"]),
                          volumes=volumes, serviceIds=[app["Id"], caddy["Id"]], web=expected_web)
            verify_prior(host, result, web)
            return result
        except BaseException:
            path.unlink()
            raise


def capture_and_place(root, config, directory, docker, web, expected_web, source_hashes, *,
                      head, tree, commit, server_hashes, receipts, reader, token):
    """Private per-release workspace is shared with the existing seal routine."""
    from rtc_cache_host import place
    from rtc_publication_receipt import validated
    import hashlib

    qualified, published = receipts
    validated({"head": head}, receipts)
    data = commit.encode()
    pair.require(re.fullmatch("[0-9a-f]{40}", tree) and commit.startswith("tree " + tree + "\n") and
                 hashlib.sha1(f"commit {len(data)}\0".encode() + data).hexdigest() == head, "Unexpected release commit")
    observed = capture(root, config, directory, docker, web, expected_web, source_hashes)
    approval = dict(observed, operation="cache", commit=commit, release=head, sourceSha256=server_hashes,
                    qualified=pair.digest(qualified), published=pair.digest(published), reader=reader, credential="publisher")
    raw = json.dumps(approval, sort_keys=True, separators=(",", ":")).encode()
    generation = pair.digest(raw)
    for blob in (qualified, published, raw):
        write_private_bytes(directory / pair.digest(blob), blob)
    write_private_bytes(directory / "active", json.dumps(generation).encode())
    place(root, directory, docker, dict(operation="cache", release=head, tree=tree, generation=generation, token=token), web)
    return {"generation": generation, "release": head, "tree": tree, "web": expected_web}
