"""Exercise cleanup against disposable release trees and synthetic Docker inventory."""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import release_cleanup as cleanup


def test(home):
    root = home / ".local/share/bili-watch-party-deploy"
    config = home / ".config/bili-watch-party"
    releases = root / "releases"
    for path in (config, releases):
        path.mkdir(mode=0o700, parents=True)
    root.chmod(0o700)
    (config / "compose-project").write_text("watch")
    def attempt(letter):
        directory = releases / (letter * 40 + ".abc12345")
        directory.mkdir(mode=0o700)
        (directory / "Caddyfile").write_text("fixture")
        (directory / ".release-inventory.json").write_text(json.dumps({"Caddyfile": "001f1993905d81b471eeaa840432cf35aedaea61"}))
        return directory
    serving, pending, obsolete, unknown, cache_target = map(attempt, "abcdf")
    # A worker died before extracting the complete tar.
    (obsolete / "Caddyfile").unlink()
    archive = root / ".rtc-archive.12345678"
    archive.write_bytes(b"incomplete")
    archive.chmod(0o600)
    auth = config / ".rtc-ghcr.01234567"
    auth.mkdir(mode=0o700)
    (auth / "config.json").write_text('{"auths":{"ghcr.io":{"auth":"fixture"}}}')
    (auth / "config.json").chmod(0o600)
    approvals = config / "rtc-cache-approvals"
    approvals.mkdir(mode=0o700)
    def save(value):
        data = json.dumps(value).encode()
        pin = hashlib.sha256(data).hexdigest()
        (approvals / pin).write_bytes(data)
        return pin
    approved_image = "ghcr.io/plutoless/bili-watch-party@sha256:" + "8"*64
    plan = save(dict(published=save({"imageRef": approved_image}), qualified=save({"imageId": "sha256:"+"9"*64}),
                     directory=str(cache_target), serviceIds=["1"*64, "2"*64]))
    (approvals / "active").write_text(json.dumps(plan))
    (unknown / "notes").write_text("keep")
    stray = releases / ("e"*40 + ".abc12345")
    stray.mkdir()
    (config / "rtc-release.json").write_text(json.dumps(dict(release="b"*40,
        rollback=dict(release="b"*40, directory=str(pending), image="sha256:"+"2"*64, caddyImage="sha256:"+"3"*64))))
    def image(letter):
        return dict(Id="sha256:"+letter*64, RepoTags=["watch-app:"+letter*40], RepoDigests=[],
                    Config=dict(Labels={"com.docker.compose.project":"watch","com.docker.compose.service":"app"},
                                Env=["RELEASE_SHA="+letter*40]))
    images = list(map(image, "abcf"))
    registry = dict(image("9"), RepoTags=[], RepoDigests=[approved_image])
    images.append(registry)
    (serving / "compose.yaml").write_text("services: {}")
    # The compose projection still references image f, although image a is running.
    cache_id = "k"*25
    cache = dict(ID=cache_id, CreatedAt="2025-02-07T07:15:11Z", Shared=False, Mutable=False, Reclaimable=True)
    cache_rows = [cache, dict(cache, ID="z"*25, Shared=True)]
    ownership = config / "retired-cache.json"
    ownership.write_text(json.dumps(dict(project="watch", daemon="fixture", records={
        row["ID"]: dict(release="c"*40, createdAt=row["CreatedAt"]) for row in cache_rows})))
    ownership.chmod(0o600)
    def inventory(*args, **kwargs):
        if args[0] == "info": return "fixture"
        if args[:2] == ("buildx", "du"):
            return "\n".join(json.dumps(r) for r in cache_rows if "--filter" not in args or "id~=^"+r["ID"]+"$" in args)
        if args[:2] == ("buildx", "prune"):
            assert "default" in args and "id~=^"+cache_id+"$" in args and 'private=""' in args and 'immutable=""' in args
            cache_rows.remove(cache)
            return ""
        if args[:2] == ("ps", "-aq"): return "app\ncaddy"
        if args[0] == "inspect":
            return json.dumps([dict(Id=name, Image=images[0]["Id"], Config=dict(Image=images[0]["RepoTags"][0],
                Env=["RELEASE_SHA="+"a"*40], Labels={"com.docker.compose.project":"watch",
                "com.docker.compose.service":name, "com.docker.compose.project.working_dir":str(serving),
                "com.docker.compose.project.config_files":str(serving / "compose.yaml")}),
                State=dict(Status="running", Health=dict(Status="healthy")), Mounts=[]) for name in args[1:]])
        if args[0] == "compose": return "watch-app:"+"f"*40
        if args[:2] == ("image", "ls"): return "\n".join(i["Id"] for i in images)
        if args[:2] == ("image", "inspect"): return json.dumps([i for i in images if i["Id"] in args[2:]])
        if args[:2] == ("image", "rm"):
            assert args[-1] == "watch-app:"+"c"*40
            images.remove(next(i for i in images if i["RepoTags"] == [args[-1]]))
            return ""
        raise AssertionError(args)
    with patch.object(cleanup, "docker", side_effect=inventory):
        cleanup.run(home)
        cleanup.run(home)
    assert not obsolete.exists() and not archive.exists() and not auth.exists()
    assert all(p.exists() for p in (serving, pending, stray, unknown / "notes", cache_target))
    assert len(cache_rows) == 1 and cache_rows[0]["Shared"]
    assert [i["Id"][-1] for i in images] == ["a", "b", "f", "9"]


with tempfile.TemporaryDirectory() as temp:
    test(Path(temp).resolve())
print("Successive and repeated cleanup kept serving, Compose, pending and unknown inputs")
