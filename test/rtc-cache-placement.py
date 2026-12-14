"""Cache placement command fixture. Docker and the reader API consume only synthetic inputs."""
from email.message import Message
import base64
import hashlib
import json
import os
from pathlib import Path
import sys
import subprocess
from tempfile import TemporaryDirectory, TemporaryFile
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import rtc_cache_host as cache

FAKE_DOCKER = '''#!PYTHON
import sys,json,os
from pathlib import Path
root = Path(__file__).parent
args = sys.argv[1:]
assert args[:2] == ["--host", "unix:///var/run/docker.sock"]
a = args[2:]
if a[0] == "--config":
    auth = Path(a[1]) / "config.json"
    assert auth.is_symlink() and json.loads(auth.read_bytes()) == {"auths":{"ghcr.io":{"auth":"AUTH"}}}
    a = a[2:]
with (root / "calls").open("a") as log: print(json.dumps(a), file=log)
data = json.loads((root / "state").read_bytes())
if a[0] == "manifest":
    assert a == ["manifest","inspect",data["ref"]]
    print(json.dumps({"schemaVersion":2,"config":{"digest":data["registryConfig"]},"layers":[{"size":1234}]}))
elif a[0] == "pull": assert a == ["pull","--platform","linux/amd64",data["ref"]]
elif a == ["info","--format","{{.DockerRootDir}}"]: print(root)
elif a[0] == "info": print(data["store"])
elif a[0] == "version": print("linux/amd64")
elif a[0] == "image" and not data.get("cached") and not any(json.loads(row)[0]=="pull" for row in (root/"calls").read_text().splitlines()): sys.exit(1)
elif a[0] == "image": print(json.dumps([{"Os":"linux","Architecture":"amd64","Id":data["id"],"RepoDigests":[data["ref"]]}]))
elif a[0] == "run":
    assert "--rm" in a and "--pull=never" in a and a[a.index("--network")+1]=="none"
    assert a[-8:-5] == ["/bin/sh",data["ref"],"-ec"]
    assert 'test "$RELEASE_SHA" = "$1"' in a[-5] and "sha256sum -c -" in a[-5]
    assert "/app/src/server.js" in a[-5] and "/app/src/rtc-runtime.js" in a[-5]
    assert a[-5].endswith("--check-rtc-runtime --require-playback-receipts")
    assert a[-4:] == ["sh",data["release"],"5"*64,"6"*64]
elif a[0] == "volume": print(json.dumps([{"Name":"data","CreatedAt":"one"}]))
else: raise AssertionError(a)
'''


def test():
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        records = root / "records"
        records.mkdir(mode=0o700)
        def save(data):
            raw = json.dumps(data).encode()
            pin = cache.pair.digest(raw)
            path = records / pin
            path.write_bytes(raw)
            path.chmod(0o600)
            return pin
        token = "ghp_fixture"
        docker = root / "docker"
        docker.write_text(FAKE_DOCKER.replace("PYTHON", sys.executable).replace("AUTH", base64.b64encode(("reader:"+token).encode()).decode()))
        docker.chmod(0o700)
        tree = "a"*40
        commit = f"tree {tree}\n\nfixture\n"
        head = hashlib.sha1(f"commit {len(commit)}\0{commit}".encode()).hexdigest()
        config = "sha256:" + "2"*64
        ref = "ghcr.io/plutoless/bili-watch-party@sha256:" + "3"*64
        identity = dict(sourceSha=head,imageId=config,manifestSha256="4"*64)
        build = save(dict(identity,platform="linux/amd64",uid=1000,positive="accepted",wrongDigest="refused",playbackReceipts=True))
        published = save(dict(identity,imageRef=ref,packageId="17650960",unpackedBytes=256*1024**2,compressedBytes=1234))
        service = {"directory":"fixture","mounts":[["/data","volume","data",True]]}
        prior = dict(project="fixture",daemon="daemon",app=service,caddy=service)
        volume = cache.pair.digest(json.dumps({"Name":"data","CreatedAt":"one"},sort_keys=True).encode())
        web = {"id":"dpl_prior"}
        class Web:
            def observe(self):
                pulled = any(json.loads(line)[0] == "pull" for line in (root/"calls").read_text().splitlines())
                return {} if case == "after-drift" and pulled else web
        app, caddy = [dict(Id=i,RestartCount=0,State={"StartedAt":"one"}) for i in ("app","caddy")]
        for case in ("classic","containerd","cached","low-space","source-file","after-drift","registry-config","wrong-source","reader","alias","volume","service","preview","daemon","stale","journal"):
            snapshot = dict(store="classic", operation="cache",release=head,commit=commit,qualified=build,published=published,
                            prior=prior,snapshot={},preview={},sourceSha256=dict(server="5"*64,loader="6"*64),reader="reader",web=web,serviceIds=["app","caddy"],volumes={"data":volume})
            state = dict(release=head,ref=ref,store="daemon|overlay2|",registryConfig=config,id=config)
            if case == "cached": state["cached"] = True
            if case == "containerd":
                snapshot["store"] = "containerd"
                state.update(store="daemon|overlayfs|io.containerd.snapshotter.v1",id=ref.split("@")[1])
            if case == "source-file": snapshot["sourceSha256"]["loader"] = "7"*64
            if case == "registry-config": state["registryConfig"] = "foreign"
            if case == "alias": snapshot["web"] = {}
            if case == "volume": snapshot["volumes"] = {"data":"foreign"}
            if case == "service": snapshot["serviceIds"] = ["foreign","caddy"]
            if case == "daemon": state["store"] = "other|overlay2|"
            if case == "journal": (root/"rtc-pair.json").touch()
            (root/"state").write_text(json.dumps(state))
            (root/"calls").write_text("")
            req = dict(generation=save(snapshot),release=head,tree=tree,token=token,operation="cache")
            (records/"active").write_text(json.dumps("0"*64 if case=="stale" else req["generation"]))
            (records/"active").chmod(0o600)
            if case == "wrong-source": req["tree"] = "b"*40
            # On macOS emulate only Linux's anonymous fd allocation; the fake CLI opens the real inherited fd.
            def memory(name):
                with TemporaryFile() as f: return os.dup(f.fileno())
            free = 1024 if case == "low-space" else (1100 if case == "cached" else 1500) * 1024**2
            with patch("shutil.disk_usage", return_value=Mock(free=free)), \
                 patch.object(os,"memfd_create",getattr(os,"memfd_create",memory),create=True), \
                 patch.object(cache,"verify_reader",side_effect=ValueError() if case=="reader" else None), \
                 patch.object(cache.pair.ComposePair,"inventory",return_value={}), \
                 patch.object(cache.pair.ComposePair,"original_services",return_value=(app,caddy),
                              side_effect=ValueError() if case=="preview" else None), \
                 patch.object(cache.pair.ComposePair,"identify",return_value=prior):
                try: cache.place(root,records,[str(docker),"--host","unix:///var/run/docker.sock"],req,Web())
                except (RuntimeError, ValueError, subprocess.CalledProcessError) as exc:
                    assert case not in ("classic","containerd","cached"), case
                    phases = {"source-file":"loader", "after-drift":"alias-readback", "volume":"volumes",
                              "service":"services", "preview":"services"}
                    if case in phases:
                        assert isinstance(exc, cache.PlacementFailure) and str(exc) == phases[case], case
                else: assert case in ("classic","containerd","cached"), case
            ops = [json.loads(line)[0] for line in (root/"calls").read_text().splitlines()]
            assert ops.count("run") == ops.count("pull") + int(case == "cached"), case
            assert ops.count("pull") == int(case in ("classic","containerd","source-file","after-drift")), case
            if "pull" in ops:
                assert ops.index("pull") < len(ops)-1 and ops[-2:] == ["version","volume"] if case != "after-drift" else ops[-1] == "version"
        print("Cache fixture passed two store paths, ten pre-pull refusals, loader rejection and post-pull alias drift")

if __name__ == "__main__":
    for scopes, login, mode, allowed in (
        (["read:packages"], "reader", "reader", True), (["write:packages"], "reader", "reader", False),
        (["repo, write:packages, user:email"], "plutoless", "publisher", True),
        (["write:packages"], "plutoless", "publisher", True),
        (["write:packages"], "other", "publisher", False),
        (["repo,,write:packages"], "plutoless", "publisher", False),
        (["write:packages, repo extra"], "plutoless", "publisher", False),
        ([], "plutoless", "publisher", False), (["repo"], "plutoless", "publisher", False),
        (["read:packages"], "other", "reader", False), (["read:packages"]*2, "reader", "reader", False)):
        response = Mock(status=200, headers=Message())
        response.read.return_value = json.dumps({"login":login}).encode()
        for scope in scopes:
            response.headers["X-OAuth-Scopes"] = scope
        with patch.object(cache.http.client, "HTTPSConnection") as connection:
            connection.return_value.getresponse.return_value = response
            try: cache.verify_reader("plutoless" if mode == "publisher" else "reader", "ghp_fixture", mode)
            except RuntimeError: assert not allowed
            else: assert allowed
            connection.assert_called_once_with("api.github.com",timeout=15)
    test()
