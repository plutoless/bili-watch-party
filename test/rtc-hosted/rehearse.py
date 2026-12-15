"""Native Linux fixture. All HTTP and SSH operate in the job's loopback-only namespace."""
import gzip
import hashlib
import io
import json
import os
import shutil
from pathlib import Path
import subprocess
import tarfile
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

from rtc_candidate_snapshot import candidate_render
import rtc_pair_recovery as pair
import rtc_pair_transport as transport

root = Path.cwd()
approvals = Path.home() / ".config/bili-watch-party/rtc-pair-approvals"
journal = Path.home() / ".local/share/bili-watch-party-deploy/rtc-pair.json"
repository = "plutoless/bili-watch-party"
project = "rtcfixture"
docker = ["docker", "--host", "unix:///var/run/docker.sock"]
host = pair.ComposePair(project, docker)
run = partial(subprocess.check_output, text=True)
blobs = {}


def blob(content, media):
    digest = "sha256:" + pair.digest(content)
    blobs[digest] = (content, media)
    return {"digest": digest, "size": len(content), "mediaType": media}


def image(side, release=None):
    layer = io.BytesIO()
    with tarfile.open(fileobj=layer, mode="w") as archive:
        archive.add("node", arcname="node")
        archive.add("node", arcname="wget")
        archive.add("node", arcname="printenv")
        archive.add("node", arcname="readlink")
        # The direct writer compares the bind mount inside the running Caddy container.
        binary = shutil.which("sha256sum")
        archive.add(str(Path(binary).resolve()), arcname="sha256sum")
        for field in run(["ldd", binary]).split():
            if field.startswith("/"):
                archive.add(str(Path(field).resolve()), arcname=field.lstrip("/"))
    raw = layer.getvalue()
    layer_descriptor = blob(gzip.compress(raw), "application/vnd.docker.image.rootfs.diff.tar.gzip")
    config = {"architecture": "amd64", "os": "linux", "config": {"Env": ["PATH=/"], "Labels": {"fixture": side}},
              "rootfs": {"type": "layers", "diff_ids": ["sha256:" + pair.digest(raw)]}}
    if release:
        config["config"]["Env"].append("RELEASE_SHA=" + release)
    descriptor = blob(json.dumps(config).encode(), "application/vnd.docker.container.image.v1+json")
    media = "application/vnd.docker.distribution.manifest.v2+json"
    manifest = {"schemaVersion": 2, "mediaType": media, "config": descriptor, "layers": [layer_descriptor]}
    digest = blob(json.dumps(manifest).encode(), media)["digest"]
    ref = f"ghcr.io/{repository}@{digest}"
    run([*docker, "pull", ref])
    return ref, descriptor["digest"]


class Registry(BaseHTTPRequestHandler):
    def reply(self):
        if self.path == "/v2/":
            content, media = b"{}", "application/json"
        else:
            route, _, digest = self.path.rpartition("/")
            if route not in {f"/v2/{repository}/manifests", f"/v2/{repository}/blobs"} or digest not in blobs:
                self.send_error(404)
                return
            content, media = blobs[digest]
        self.send_response(200)
        self.send_header("Docker-Distribution-Api-Version", "registry/2.0")
        self.send_header("Content-Type", media)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Docker-Content-Digest", "sha256:" + pair.digest(content))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(content)

    do_GET = do_HEAD = reply


def receipt(data):
    payload = json.dumps(data).encode()
    pin = pair.digest(payload)
    (approvals / pin).write_bytes(payload)
    return pin


def start(side, ref, caddy, release, manifest, nonce=None):
    directory = journal.parent / "releases" / (release + ".abcdefgh")
    directory.mkdir(parents=True)
    caddyfile = directory / "Caddyfile"
    shutil.copyfile(Path(os.environ["SOURCE"]) / "Caddyfile", caddyfile)
    storage = approvals.parent / ("direct-" + side)
    storage.mkdir()
    path = storage / ("candidate-" + "4"*64 + ".json")
    services = {}
    for name in ("app", "caddy"):
        services[name] = {"image": ref if name == "app" else caddy, "network_mode": "none",
                          "entrypoint": ["node", "/app/src/server.js"], "volumes": [name + ":/data"]}
    services["caddy"]["volumes"] += ["config:/config", str(caddyfile) + ":/etc/caddy/Caddyfile:ro"]
    services["caddy"]["network_mode"] = "service:app"
    services["app"].update(restart="unless-stopped", environment={"RELEASE_SHA": release, "BILI_RTC_RUNTIME": "owned",
                                       "BILI_RTC_RUNTIME_SHA256": manifest, "AGORA_APP_ID":"a"*32,
                                       "AGORA_APP_CERTIFICATE":"b"*32, "R2_BUCKET":"fixture",
                                       "MEDIA_ORIGIN":"https://media.fixture.invalid", "R2_ACCOUNT_ID":"fixture-account",
                                       "R2_ACCESS_KEY_ID":"fixture-public-id", "R2_SECRET_ACCESS_KEY":"fixture-public-secret"},
                           healthcheck={"test": ["CMD", "/node", "healthy"], "interval": "1s"})
    if nonce:
        services["app"]["labels"] = {pair.NONCE_LABEL: nonce}
    path.write_text(json.dumps({"services": services, "volumes": {"app": {}, "caddy": {}, "config": {}}}))
    compose = [*docker, "compose", "--project-name", project, "--project-directory", str(directory), "-f", str(path)]
    path.write_bytes(subprocess.check_output([*compose, "config", "--format", "json"]))
    run([*compose, "up", "-d", "--force-recreate", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "60"])
    snapshot = {"path": str(path), "sha256": pair.digest(path.read_bytes()),
                "effective": pair.digest(subprocess.check_output([*compose, "config", "--format", "json"]))}
    web = {"id": "dpl_" + side, "release": release, "origin": "https://web.fixture.test", "project": "prj_fixture"}
    host.snapshots = (*host.snapshots, (str(directory), snapshot))
    return {"web": web, "host": host.observe()}, snapshot, compose


class Alias:
    def __init__(self, value):
        self.value = value

    def observe(self):
        return self.value

    def promote(self, target):
        self.value = target


def preview_boundary(prior, candidate, rollback, forward, compose, ref, nonce, plan, enact, owner_update):
    # The production observer must still refuse duplicate matches. This fixture-only
    # readback checks canonical service identity against the pre-preview snapshots.
    class CanonicalReadback(pair.ComposePair):
        def run(self, *args):
            if args[0] == "ps":
                args = (*args, "--filter", "label=com.docker.compose.config-hash",
                        "--filter", "label=com.docker.compose.oneoff=False")
            return super().run(*args)

    readback = CanonicalReadback(project, docker, host.snapshots)
    run([*compose, "up", "-d", "--no-build", "--pull", "never", "--no-deps", "--scale", "app=2", "app"])
    try:
        readback.observe()
    except RuntimeError as error:
        assert str(error) == "Ambiguous live service"
    else:
        raise AssertionError("Accepted a second Compose replica")
    run([*compose, "up", "-d", "--no-build", "--pull", "never", "--scale", "app=1"])
    run([*compose, "up", "-d", "--no-build", "--pull", "never", "--force-recreate", "--wait"])
    src = run([*docker, "create", "--entrypoint", "/node", ref, "/app/src/server.js"]).strip()
    changes = [arg for key, val in (("project", project), ("service", "app"), ("version", "2.40.3"))
               for arg in ("--change", "LABEL com.docker.compose." + key + "=" + val)]
    image = run([*docker, "commit", *changes, src]).strip()
    preview = run([*docker, "run", "-d", "--network", "host", "-v", "private-preview:/data", image]).strip()
    run([*docker, "exec", preview, "/node", "write", "preview-only"])

    def preview_identity():
        item, = json.loads(run([*docker, "inspect", preview]))
        assert item["State"]["Running"] and item["HostConfig"]["NetworkMode"] == "host"
        assert run([*docker, "exec", preview, "/node", "read"]).strip() == "preview-only"
        return item["Id"], item["Name"], item["State"]["StartedAt"], item["RestartCount"], item["Mounts"]

    before = preview_identity()
    try:
        host.observe()
    except RuntimeError as error:
        assert str(error) == "Ambiguous live service"
    else:
        raise AssertionError("Mutation observer accepted the preview")

    def verify(side):
        assert readback.observe() == side["host"] and preview_identity() == before
        app, caddy = [run([*compose, "ps", "-q", name]).strip() for name in ("app", "caddy")]
        assert run([*docker, "inspect", "-f", "{{.HostConfig.NetworkMode}}", caddy]).strip() == "container:" + app
        for name in ("app", "caddy"):
            assert run([*compose, "exec", "-T", name, "/node", "read"]).strip() == name

    item, = json.loads(run([*docker, "inspect", preview]))
    marked = {**plan, "recoveryIntent": {"exclusiveWriters": True, "nonce": nonce, "preview": {"id": preview, "identity": host.preview_pin(item)}}}
    owner_update(prior, rollback, candidate, before, preview_identity)
    run([*compose, "up", "-d", "--no-build", "--pull", "never", "--force-recreate", "--wait"])
    generation = receipt(marked)
    journal.unlink()  # Isolated fixture retires its completed ordinary transaction.
    operate = partial(enact, generation=generation)
    operate("prepare")
    (root / "interrupt-create").write_text(prior["host"]["project"])
    def missing_reply(op):
        try:
            operate(op)
        except RuntimeError as error:
            assert str(error) == "Incomplete SSH frame"
        else:
            raise AssertionError("Expected lost " + op + " reply")
    missing_reply("recreate")
    record = json.loads(journal.read_bytes())
    assert record["generation"] == generation and record["phase"] == "recreating"
    assert preview_identity() == before
    # The interrupted Compose operation may leave a replacement container.
    # An unknown inventory must stay untouched, including the independent preview.
    ids = run([*docker, "ps", "-aq", "--no-trunc"])
    try:
        inspected = pair.ComposePair(project, docker, host.snapshots, marked["recoveryIntent"])
        inspected.observe()
    except RuntimeError as error:
        assert str(error) == "Ambiguous live service"
    else:
        raise AssertionError("Accepted ambiguous inventory")
    assert run([*docker, "ps", "-aq", "--no-trunc"]) == ids
    assert preview_identity() == before
    print("Verified interrupted recreation preserves inventory and preview", flush=True)


def main():
    registry = ThreadingHTTPServer(("127.0.0.1", 80), Registry)
    Thread(target=registry.serve_forever, daemon=True).start()
    tree = "7" * 40
    commit = f"tree {tree}\nauthor Fixture <f@example.org> 1 +0000\ncommitter Fixture <f@example.org> 1 +0000\n\nFixture\n"
    release = hashlib.sha1(f"commit {len(commit)}\0{commit}".encode()).hexdigest()
    prior_ref, _ = image("prior")
    candidate_ref, config_id = image("candidate", release)
    # Keep both local digest references and the loopback-only source available during cutovers.
    for side, ref in (("prior", prior_ref), ("candidate", candidate_ref)):
        run([*docker, "tag", ref, "rtcfixture:" + side])
    manifest = "6" * 64
    nonce = os.urandom(32).hex()
    older, older_snapshot, _ = start("older", prior_ref, prior_ref, "0" * 40, manifest)
    candidate, forward, _ = start("candidate", candidate_ref, prior_ref, release, manifest)
    prior, rollback, compose = start("prior", prior_ref, prior_ref, "1" * 40, manifest)
    common = {"sourceSha": release, "imageId": config_id, "manifestSha256": manifest}
    qualification = {"tree": tree, "commit": commit,
                     "qualified": receipt(dict(common, platform="linux/amd64", uid=1000, positive="accepted",
                                               wrongDigest="refused", playbackReceipts=True)),
                     "published": receipt(dict(common, imageRef=candidate_ref, packageId="123"))}
    plan = dict(prior=prior, candidate=candidate, candidateSnapshot=forward, snapshot=rollback, qualification=qualification)
    generation = receipt(plan)
    alias = Alias(prior["web"])
    enact = partial(transport.coordinate, generation=generation, prior_web=prior["web"], candidate_web=candidate["web"],
                    web=alias, user="root", host="127.0.0.1", port=2222, key=root / "user", known_hosts=root / "known")
    for name in ("app", "caddy"):
        run([*compose, "exec", "-T", name, "/node", "write", name])
    enact("prepare")
    enact("recreate")
    assert host.observe() == candidate["host"] and json.loads(journal.read_bytes())["phase"] == "recreated"
    print("Verified forward recreation", candidate_ref, config_id, candidate["host"]["app"]["image"], flush=True)
    # Lose the reply after promotion and retain the served deployment.
    def lose(target):
        alias.value = target
        raise ConnectionError("synthetic lost alias reply")
    alias.promote = lose
    try:
        enact("promote")
    except ConnectionError:
        assert alias.value == candidate["web"]
    else:
        raise AssertionError("Missing promotion fault")
    del alias.promote
    assert host.observe() == candidate["host"] and alias.value == candidate["web"]
    assert json.loads(journal.read_bytes())["phase"] == "promoting"
    for name in ("app", "caddy"):
        assert run([*compose, "exec", "-T", name, "/node", "read"]).strip() == name
    print("Verified failed promotion preserved the new pair and both volumes", flush=True)
    # Reset only the disposable fixture before the independent preview test.
    run([*compose, "up", "-d", "--no-build", "--pull", "never", "--force-recreate", "--wait"])
    alias.value = prior["web"]
    cache = dict(prior=prior["host"], snapshot=rollback, published=qualification["published"], release=release,
                 store="containerd")
    _, projection, forward = candidate_render(approvals, approvals, cache, docker, nonce,
                                               dict(nonce=nonce, exclusiveWriters=True))
    marked = dict(host=projection, web=candidate["web"])
    host.snapshots = (*host.snapshots, (prior["host"]["app"]["directory"], forward))
    assert host.observe() == prior["host"]
    print("Projected the marked candidate without starting its App", flush=True)
    plan = {**plan, "candidate": marked, "candidateSnapshot": forward}
    from owner_update import rehearse_owner_update
    owner_update = partial(rehearse_owner_update, root, journal, approvals, docker, common, candidate_ref, commit, tree, older, older_snapshot)
    preview_boundary(prior, marked, rollback, forward, compose, prior_ref, nonce, plan, enact, owner_update)
    registry.shutdown()


if __name__ == "__main__":
    main()
