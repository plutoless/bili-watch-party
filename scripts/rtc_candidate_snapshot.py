"""Generate a candidate snapshot from the verified retained Compose model, before starting the candidate services."""
import copy
import json

from rtc_pair_recovery import ComposePair, NONCE_LABEL, digest, private, require
from rtc_pair_transport import private_record
from rtc_trial_receipt import write_private_bytes
from rtc_private_sources import apply_settings, configured_mode


def candidate_render(directory, records, cache, docker, nonce, intent, *, private_sources=None):
    private(directory, 0o700)
    prior = cache["prior"]
    published = private_record(records, cache["published"])
    wd = prior["app"]["directory"]
    host = ComposePair(prior["project"], docker, [(wd, cache["snapshot"])], intent)
    args, model = host.render_snapshot(wd, cache["snapshot"])
    host.rollback_command(prior, cache["snapshot"])
    app = model["services"]["app"]
    ref = published["imageRef"]
    image = published["imageId"] if cache["store"] == "classic" else ref.split("@")[1]
    host.verify_placed_image({"daemon": prior["daemon"], "app": {"ref": ref, "image": image}}, published["imageId"])
    config = json.loads(host.run("image", "inspect", "--format", "{{json .Config}}", ref))
    defaults = dict(entry.split("=", 1) for entry in config["Env"])
    require(defaults["RELEASE_SHA"] == published["sourceSha"] == cache["release"] and
            set(config.get("Volumes") or {}) <= {m[0] for m in prior["app"]["mounts"]}, "Unsupported candidate image")
    require(app.get("entrypoint") == ["node", "/app/src/server.js"] and
            app["environment"]["BILI_RTC_RUNTIME"] == "owned", "Unsupported candidate entrypoint")
    caddy = model["services"]["caddy"]
    if caddy.get("network_mode") == "service:app":
        health = app.get("healthcheck", {})
        require(not health.get("disable") and health.get("test", [])[:1] in (["CMD"], ["CMD-SHELL"]),
                "Shared Caddy namespace requires an App health check")
        dependency = caddy.setdefault("depends_on", {}).setdefault("app", {})
        dependency.update(condition="service_healthy", required=True)
    if private_sources:
        apply_settings(app["environment"], private_sources)
    app["image"] = ref
    app["environment"]["BILI_RTC_RUNTIME_SHA256"] = published["manifestSha256"]
    if "RELEASE_SHA" in app["environment"]:
        app["environment"]["RELEASE_SHA"] = cache["release"]
    app.setdefault("labels", {})[NONCE_LABEL] = nonce
    path = directory / ("candidate-" + nonce + ".json")
    data = json.dumps(model, sort_keys=True, separators=(",", ":")).encode()
    write_private_bytes(path, data)
    forward = [*args[:-1], str(path)]
    rendered = host.run(*forward, "config", "--format", "json")
    require(json.loads(rendered) == model, "Candidate render changed on replay")
    snapshot = dict(path=str(path), sha256=digest(data), effective=digest(rendered))
    if "caddySha256" in cache["snapshot"]:
        snapshot["caddySha256"] = cache["snapshot"]["caddySha256"]
    host.snapshots.append((wd, snapshot))
    projected = copy.deepcopy(prior)
    defaults.update({k: v.replace("$$", "$") for k, v in app["environment"].items()})
    if private_sources is not None:
        snapshot["privateSourceMode"] = configured_mode(docker, ref, defaults)
    env = sorted(k + "=" + v for k, v in defaults.items())
    projected["app"].update(image=image, ref=ref, release=cache["release"], manifest=published["manifestSha256"],
                            environment=digest(json.dumps(env).encode()))
    for name in ("app", "caddy"):
        service, value = host.run(*forward, "config", "--hash", name).decode().split()
        require(service == name, "Unexpected Compose service")
        projected[name]["config"] = value
    host.rollback_command(projected, snapshot)
    host.validate_marker(projected, snapshot)
    return host, projected, snapshot
