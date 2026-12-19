"""Capture the serving RTC-on Compose pair for a direct release, entirely on the deploy host."""
import json
from pathlib import Path
import re
import subprocess
import sys

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import rtc_pair_recovery as pair
from rtc_private_sources import PrivateSourceConfigError, requested_settings
from rtc_cache_host import PLACEMENT_PHASES, PlacementFailure, placement_check, verify_prior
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
        pair.require(web.observe() == expected_web, "Active release or alias drift")
        previous = pair.read(journal) if journal.exists() else None
        inventory = host.inventory()
        previews = [item for item in inventory.values() if item["HostConfig"]["NetworkMode"] == "host"]
        pair.require(len(previews) <= 1, "Unexpected preview inventory")
        pin = None
        if previews:
            preview, = previews
            pin = {"id": preview["Id"], "identity": host.preview_pin(preview)}
        host.intent = {"preview": pin}
        app, caddy = host.original_services(inventory, healthy=True)
        labels = [item["Config"]["Labels"] for item in (app, caddy)]
        wd = Path(labels[0][pair.PREFIX + "project.working_dir"])
        pair.require(wd == wd.resolve() and wd.parent == root / "releases", "Foreign working directory")
        files = [wd / name for name in COMPOSE_FILES]
        provenance = labels[0][pair.PREFIX + "project.config_files"].split(",")
        pair.require(all(label[pair.PREFIX + "project.working_dir"] == str(wd) and
                         label[pair.PREFIX + "project.config_files"].split(",") == provenance
                         for label in labels), "Different Compose provenance")
        caddy_hash = source_hashes["Caddyfile"]
        caddy_file = wd / "Caddyfile"
        target = "/etc/caddy/Caddyfile"
        mount, = [m for m in caddy["Mounts"] if m["Destination"] == target]
        pair.require(mount["Type"] == "bind" and not mount["RW"] and mount["Source"] == str(caddy_file)
                     and caddy_file == caddy_file.resolve() and pair.digest(caddy_file.read_bytes()) == caddy_hash
                     and host.run("exec", caddy["Id"], "sha256sum", target).decode().split() == [caddy_hash, target],
                     "Serving Caddyfile changed")
        retained = None
        if provenance == list(map(str, files)):
            pair.require(set(source_hashes) == {*COMPOSE_FILES, "Caddyfile"} and all(
                f == f.resolve() and pair.digest(f.read_bytes()) == source_hashes[f.name] for f in files),
                "Predecessor Compose source changed")
        else:
            pair.require(len(provenance) == 1, "Unknown Compose provenance")
            path = Path(provenance[0])
            pair.require(path == path.resolve() and path.parent.parent == config and
                         path.parent.name.startswith("direct-"), "Foreign predecessor snapshot")
            pair.private(path.parent, 0o700)
            pair.private(path, 0o600)
            approvals = config / "rtc-pair-approvals"
            pair.private(approvals, 0o700)
            from rtc_pair_transport import private_record
            matches = set()
            for record in approvals.iterdir():
                if re.fullmatch("[0-9a-f]{64}", record.name):
                    plan = private_record(approvals, record.name)
                    for side, field in (("prior", "snapshot"), ("candidate", "candidateSnapshot")):
                        if side in plan and plan[field]["path"] == str(path) and (
                                plan[side].get("web") == expected_web or (previous and
                                plan[side].get("host") in (previous["prior"]["host"], previous["candidate"]["host"]))):
                            matches.add((plan[field]["sha256"], plan[field]["effective"]))
            retained = path.read_bytes()
            pair.require(len(matches) == 1, "Unbound predecessor snapshot")
            retained_hash, effective_hash = matches.pop()
            pair.require(pair.digest(retained) == retained_hash, "Predecessor snapshot changed")
        live_env = dict(value.split("=", 1) for value in app["Config"]["Env"])
        pair.require(live_env["RELEASE_SHA"] == expected_web["release"] or previous, "Unpaired predecessor")
        pair.require(all(re.fullmatch("[0-9a-fA-F]{32}", live_env.get(key, "")) for key in
                         ("AGORA_APP_ID", "AGORA_APP_CERTIFICATE")), "Serving RTC signing configuration unavailable")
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
        raw = retained if retained is not None else subprocess.run([*source, "config", "--format", "json"], env=env, cwd=wd,
                             capture_output=True, check=True).stdout
        path = directory / "predecessor.json"
        write_private_bytes(path, raw)
        try:
            rendered = host.run(*args[len(docker):], "-f", str(path), "config", "--format", "json")
            if retained is not None:
                pair.require(pair.digest(rendered) == effective_hash, "Retained predecessor render changed")
            snapshot = dict(path=str(path), sha256=pair.digest(raw), effective=pair.digest(rendered), caddySha256=caddy_hash)
            host.snapshots = [(str(wd), snapshot)]
            prior = host.identify({"app": [app], "caddy": [caddy]}, None)
            pair.verify_previous_run(journal, dict(host=prior, web=expected_web))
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
                      head, tree, commit, server_hashes, receipts, reader, token, credential):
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
                    qualified=pair.digest(qualified), published=pair.digest(published), reader=reader, credential=credential)
    raw = json.dumps(approval, sort_keys=True, separators=(",", ":")).encode()
    generation = pair.digest(raw)
    with pair.locked(root):
        for blob in (qualified, published, raw):
            write_private_bytes(directory / pair.digest(blob), blob)
        write_private_bytes(directory / "active", json.dumps(generation).encode())
    place(root, directory, docker, dict(operation="cache", release=head, tree=tree, generation=generation, token=token), web)
    return {"generation": generation, "release": head, "tree": tree, "web": expected_web}


def prepare_direct(home, directory, docker, web, request, *, head, tree):
    """Bind custodian-supplied stage bytes, then prepare the writer's exact private plan."""
    import base64
    from functools import partial
    from rtc_candidate_snapshot import candidate_render
    from rtc_successor_plan import install, seal
    from rtc_live_checks import validate_hashes

    raw = base64.b64decode(request["approval"], validate=True)
    approved = json.loads(raw)
    stage = request["stage"]
    prior, candidate = request["prior"], request["candidate"]
    pair.require(stage["approvalSha256"] == pair.digest(raw) and
                 approved["head"] == stage["head"] == candidate["release"] == head and
                 approved["tree"] == stage["tree"] == tree and
                 approved["prior"] == stage["prior"] == prior["id"] and stage["candidate"] == candidate["id"] and
                 prior["id"] != candidate["id"] and approved["publicationRun"] == stage["publicationRun"] and
                 prior["origin"] == candidate["origin"] == approved["target"]["WEB_ORIGIN"] and
                 prior["project"] == candidate["project"] == approved["target"]["VERCEL_PROJECT_ID"] and
                 stage["apiOrigin"] == approved["target"]["API_ORIGIN"], "Unpaired stage approval")
    validate_hashes(stage["webHashes"])
    for target in (candidate, prior):
        pair.require(web.request("ready", deployment=target["id"]) == target, "Unverified READY deployment")
    receipts = [base64.b64decode(approved[k], validate=True) for k in ("build", "publication")]
    root = home / ".local/share/bili-watch-party-deploy"
    config = home / ".config/bili-watch-party"
    sources = requested_settings(config, docker) if request.get("configurePrivateSources") is True else None
    placement = capture_and_place(root, config, directory, docker, web, prior, request["composeHashes"],
                                  head=head, tree=tree, commit=request["commit"], server_hashes=request["serverHashes"],
                                  receipts=receipts, reader=request["reader"], credential=request["credential"], token=request.pop("token"))
    data = json.dumps(placement, sort_keys=True, separators=(",", ":")).encode()
    path = directory / ("cache-placement-" + placement["generation"] + ".json")
    with placement_check("receipt"):
        write_private_bytes(path, data)
    cache = pair.read(directory / placement["generation"])
    render = partial(candidate_render, directory, directory, cache, docker, private_sources=sources)
    generation, payload = seal(root, directory, path, stage, raw, web, lambda d: web.request("ready", deployment=d),
                               render, placement_sha256=pair.digest(data), exclusive_writers=False, production_queue=True)
    destination = config / "rtc-pair-approvals"
    destination.mkdir(mode=0o700, exist_ok=True)
    with pair.locked(root):
        install(destination, directory, generation, payload)
    result = {"digest": generation}
    if sources is not None:
        result["privateSourceMode"] = json.loads(payload)["candidateSnapshot"]["privateSourceMode"]
    return result


if __name__ == "__main__":
    import sys
    import tempfile
    from rtc_pair_transport import WebChannel, send
    try:
        head, tree, run = sys.argv[1:]
        pair.require(re.fullmatch("[0-9a-f]{40}", head) and re.fullmatch("[0-9a-f]{40}", tree) and
                     re.fullmatch("[1-9][0-9]{0,19}", run), "Unexpected prepare identity")
        frame = sys.stdin.buffer.readline(262145)
        pair.require(len(frame) <= 262144 and frame.endswith(b"\n"), "Invalid prepare frame")
        home = Path.home()
        config = home / ".config/bili-watch-party"
        pair.private(config, 0o700)
        # Snapshot bytes here must survive lost replies and same-generation recovery.
        directory = Path(tempfile.mkdtemp(prefix="direct-" + run + "-", dir=config))
        result = prepare_direct(home, directory, ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock"],
                                WebChannel(run), json.loads(frame), head=head, tree=tree)
        send(sys.stdout.buffer, dict(generation=run, verb="sealed", **result))
    except PrivateSourceConfigError:
        send(sys.stdout.buffer, dict(generation=run, verb="private-source-config-error"))
        raise SystemExit("Invalid private source configuration") from None
    except PlacementFailure as exc:
        if str(exc) in PLACEMENT_PHASES:
            send(sys.stdout.buffer, dict(generation=run, verb="placement-failure", phase=str(exc)))
        raise SystemExit("Direct preparation incomplete") from None
    except Exception:
        raise SystemExit("Direct preparation incomplete") from None
