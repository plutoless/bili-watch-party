"""Native Linux fixture. All HTTP and SSH operate in the job's loopback-only namespace."""
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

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


def image(side):
    layer = io.BytesIO()
    with tarfile.open(fileobj=layer, mode="w") as archive:
        archive.add("node", arcname="node")
    raw = layer.getvalue()
    layer_descriptor = blob(gzip.compress(raw), "application/vnd.docker.image.rootfs.diff.tar.gzip")
    config = {"architecture": "amd64", "os": "linux", "config": {"Env": ["PATH=/"], "Labels": {"fixture": side}},
              "rootfs": {"type": "layers", "diff_ids": ["sha256:" + pair.digest(raw)]}}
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


def start(side, ref, caddy, release, manifest):
    directory = root / side
    directory.mkdir()
    path = directory / "compose.json"
    services = {}
    for name in ("app", "caddy"):
        services[name] = {"image": ref if name == "app" else caddy, "network_mode": "none",
                          "entrypoint": ["node", "/app/src/server.js"], "volumes": [name + ":/data"]}
    services["app"].update(environment={"RELEASE_SHA": release, "BILI_RTC_RUNTIME": "owned",
                                       "BILI_RTC_RUNTIME_SHA256": manifest},
                           healthcheck={"test": ["CMD", "/node", "healthy"], "interval": "1s"})
    path.write_text(json.dumps({"services": services, "volumes": {"app": {}, "caddy": {}}}))
    compose = [*docker, "compose", "--project-name", project, "--project-directory", str(directory), "-f", str(path)]
    run([*compose, "up", "-d", "--force-recreate", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "60"])
    snapshot = {"path": str(path), "sha256": pair.digest(path.read_bytes()),
                "effective": pair.digest(subprocess.check_output([*compose, "config", "--format", "json"]))}
    web = {"id": "dpl_" + side, "release": release, "origin": "https://web.fixture.test", "project": "prj_fixture"}
    return {"web": web, "host": host.observe()}, snapshot, compose


class Alias:
    def __init__(self, value):
        self.value = value

    def observe(self):
        return self.value

    def promote(self, target):
        self.value = target


def main():
    registry = ThreadingHTTPServer(("127.0.0.1", 80), Registry)
    Thread(target=registry.serve_forever, daemon=True).start()
    prior_ref, _ = image("prior")
    candidate_ref, config_id = image("candidate")
    registry.shutdown()
    tree = "7" * 40
    commit = f"tree {tree}\nauthor Fixture <f@example.org> 1 +0000\ncommitter Fixture <f@example.org> 1 +0000\n\nFixture\n"
    release = hashlib.sha1(f"commit {len(commit)}\0{commit}".encode()).hexdigest()
    manifest = "6" * 64
    candidate, forward, _ = start("candidate", candidate_ref, prior_ref, release, manifest)
    prior, rollback, compose = start("prior", prior_ref, prior_ref, "1" * 40, manifest)
    common = {"sourceSha": release, "imageId": config_id, "manifestSha256": manifest}
    qualification = {"tree": tree, "commit": commit,
                     "qualified": receipt(dict(common, platform="linux/amd64", uid=1000, positive="accepted",
                                               wrongDigest="refused", playbackReceipts=True)),
                     "published": receipt(dict(common, imageRef=candidate_ref, packageId="123"))}
    generation = receipt(dict(prior=prior, candidate=candidate, candidateSnapshot=forward, snapshot=rollback,
                              qualification=qualification))
    alias = Alias(prior["web"])
    enact = partial(transport.coordinate, generation=generation, prior_web=prior["web"], candidate_web=candidate["web"],
                    web=alias, user="root", host="127.0.0.1", port=2222, key=root / "user", known_hosts=root / "known")
    for name in ("app", "caddy"):
        run([*compose, "exec", "-T", name, "/node", "write", name])
    enact("prepare")
    enact("recreate")
    assert host.observe() == candidate["host"] and json.loads(journal.read_bytes())["phase"] == "recreated"
    print("Verified forward recreation", candidate_ref, config_id, candidate["host"]["app"]["image"], flush=True)
    # Lose the reply after alias promotion. A fresh endpoint must compensate the committed side effect.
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
    enact("recover")
    assert host.observe() == prior["host"] and alias.value == prior["web"]
    assert json.loads(journal.read_bytes())["phase"] == "restored"
    for name in ("app", "caddy"):
        assert run([*compose, "exec", "-T", name, "/node", "read"]).strip() == name
    print("Verified exact paired recovery and both retained volume markers", flush=True)


if __name__ == "__main__":
    main()
