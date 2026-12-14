"""Isolated forced command for one approved successor cache pull on the deployment daemon."""
from contextlib import contextmanager
import base64
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import subprocess

sys.path.insert(0, str(Path(__file__).resolve().parent))
import release_space
import rtc_pair_recovery as pair
from rtc_pair_transport import private_record, receive, send, WebChannel
import rtc_publication_receipt as publication


# Only these fixed labels may cross the direct preparation protocol.
PLACEMENT_PHASES = ("loader", "store", "services", "alias-readback", "volumes", "restart", "receipt")


class PlacementFailure(RuntimeError):
    pass


@contextmanager
def placement_check(phase):
    try:
        yield
    except Exception as exc:
        raise PlacementFailure(phase) from exc


def verify_reader(login, token, credential="reader"):
    pair.require(re.fullmatch("[A-Za-z0-9][A-Za-z0-9-]{0,38}", login) and
                 re.fullmatch("ghp_[A-Za-z0-9]{1,100}", token), "Missing registry reader")
    conn = http.client.HTTPSConnection("api.github.com", timeout=15)
    try:
        conn.request("GET", "/user", headers={"Authorization": "Bearer " + token, "User-Agent": "rtc-cache-placement"})
        response = conn.getresponse()
        scopes = response.headers.get_all("X-OAuth-Scopes")
        pair.require(response.status == 200 and scopes and len(scopes) == 1, "Missing registry scopes")
        values = [value.strip(" \t") for value in scopes[0].split(",")]
        pair.require(all(re.fullmatch(r"[a-z][a-z0-9_]*(?::[a-z][a-z0-9_]*)?", value) for value in values)
                     and len(set(values)) == len(values), "Malformed registry scopes")
        pair.require(((credential == "reader" and values == ["read:packages"]) or
                      (credential == "publisher" and login == "plutoless" and "write:packages" in values)) and
                     json.loads(response.read(65537))["login"] == login, "Unapproved registry reader")
    finally:
        conn.close()


def pull(root, host, pub, image, login, token, check_before_pull):
    ref, config = pub["imageRef"], pub["imageId"]
    # The private directory contains only a link. Kernel closes the credential even after SIGKILL.
    with tempfile.TemporaryDirectory() as directory, os.fdopen(os.memfd_create("rtc-cache-auth"), "w+b") as auth:
        encoded = base64.b64encode((login + ":" + token).encode()).decode()
        auth.write(json.dumps({"auths": {"ghcr.io": {"auth": encoded}}}).encode())
        auth.flush()
        (Path(directory) / "config.json").symlink_to(f"/dev/fd/{auth.fileno()}")
        def docker(*args):
            auth.seek(0)
            return subprocess.run([*host.docker, "--config", directory, *args], check=True,
                                  env={"PATH": "/usr/bin:/bin", "HOME": directory}, capture_output=True,
                                  pass_fds=(auth.fileno(),)).stdout
        manifest = json.loads(docker("manifest", "inspect", ref))
        pair.require(manifest["schemaVersion"] == 2 and manifest["config"]["digest"] == config and
                     manifest["layers"], "Unexpected registry manifest")
        store = host.run("info", "--format", "{{.DockerRootDir}}").decode().strip()
        sizes = [layer["size"] for layer in manifest["layers"]]
        pair.require(all(type(size) is int and size > 0 for size in sizes), "Invalid layer sizes")
        local = subprocess.run([*host.docker, "image", "inspect", ref], capture_output=True)
        unpacked, compressed = pub.get("unpackedBytes", release_space.RTC_UNPACKED), sum(sizes)
        if "compressedBytes" in pub:
            pair.require(pub["compressedBytes"] == compressed, "Publication layer sizes changed")
        cached = local.returncode == 0
        if cached:
            item, = json.loads(local.stdout)
            pair.require(item["Id"] == image and ref in item["RepoDigests"] and
                         (item["Os"], item["Architecture"]) == ("linux", "amd64"), "Cached image identity changed")
            unpacked = compressed = 0
        release_space.measure(root, store, unpacked, compressed, before=True)
        check_before_pull()
        if not cached:
            docker("pull", "--platform", "linux/amd64", ref)
        release_space.measure(root, store, unpacked, compressed, before=False)


def verify_prior(host, approval, web):
    with placement_check("services"):
        inventory = host.inventory()
        app, caddy = host.original_services(inventory, healthy=True)
        prior = approval["prior"]
        pair.require(host.identify({"app": [app], "caddy": [caddy]}, None) == prior and
                     [app["Id"], caddy["Id"]] == approval["serviceIds"] and
                     prior["app"]["directory"] == prior["caddy"]["directory"], "Predecessor changed")
    with placement_check("alias-readback"):
        pair.require(web.observe() == approval["web"], "Predecessor changed")
    with placement_check("volumes"):
        volumes = sorted({m[2] for service in ("app", "caddy") for m in prior[service]["mounts"] if m[1] == "volume"})
        for name in volumes:
            record, = json.loads(host.run("volume", "inspect", name))
            pair.require(record["Name"] == name and pair.digest(json.dumps(record, sort_keys=True).encode())
                         == approval["volumes"][name], "Volume changed")
        pair.require(set(volumes) == set(approval["volumes"]), "Volume inventory changed")
    return [(i["RestartCount"], i["State"]["StartedAt"]) for i in (app, caddy)]


def place(root, records, docker, request, web):
    pair.require(set(request) == {"operation", "generation", "release", "tree", "token"} and
                 request["operation"] == "cache", "Invalid placement operation")
    pair.private(records, 0o700)
    with pair.locked(root) as (journal, _):
        pair.require(pair.read(records / "active") == request["generation"], "Inactive placement approval")
        approval = private_record(records, request["generation"])
        pair.verify_previous_run(journal, dict(host=approval["prior"], web=approval["web"]))
        head, tree = request["release"], request["tree"]
        commit = approval["commit"].encode()
        pair.require(approval["operation"] == "cache" and approval["release"] == head and
                     re.fullmatch("[0-9a-f]{40}", tree) and commit.startswith(f"tree {tree}\n".encode()) and
                     hashlib.sha1(f"commit {len(commit)}\0".encode() + commit).hexdigest() == head,
                     "Source changed")
        files = []
        for key in ("qualified", "published"):
            pin = approval[key]
            pair.require(re.fullmatch("[0-9a-f]{64}", pin), "Invalid receipt pin")
            path = records / pin
            pair.private(path, 0o600)
            data = path.read_bytes()
            pair.require(pair.digest(data) == pin, "Receipt changed")
            files.append(data)
        publication.validated({"head": head}, files)
        pub = json.loads(files[1])
        prior = approval["prior"]
        host = pair.ComposePair(prior["project"], docker, [(prior["app"]["directory"], approval["snapshot"])],
                                {"preview": approval["preview"]})
        source = approval["sourceSha256"]
        pair.require(set(source) == {"server", "loader"} and
                     all(re.fullmatch("[0-9a-f]{64}", value) for value in source.values()), "Missing source pins")
        store = host.placement_store(prior["daemon"])
        pair.require(store == approval["store"], "Daemon store changed")
        verify_reader(approval["reader"], request["token"], approval.get("credential", "reader"))
        before = verify_prior(host, approval, web)
        ref, config = pub["imageRef"], pub["imageId"]
        def still_approved():
            pair.require(host.placement_store(prior["daemon"]) == store and
                         verify_prior(host, approval, web) == before, "Placement preflight drift")
        try:
            image = config if store == "classic" else ref.split("@")[1]
            pull(root, host, pub, image, approval["reader"], request["token"], still_approved)
            host.verify_placed_image({"app": {"ref": ref, "image": image}, "daemon": prior["daemon"]}, config)
            with placement_check("loader"):
                host.run("run", "--rm", "--pull=never", "--platform", "linux/amd64", "--network", "none", "--read-only",
                         "--no-healthcheck", "--log-driver", "none", "--user", "1000:1000", "--tmpfs",
                         "/tmp:rw,exec,nosuid,nodev,size=192m,mode=1777", "--cap-drop", "ALL", "--security-opt",
                         "no-new-privileges", "-e", "BILI_RTC_RUNTIME=owned", "-e", "BILI_RTC_RUNTIME_SHA256=" + pub["manifestSha256"],
                         "-e", "AGORA_APP_ID=" + "0"*32, "-e", "AGORA_APP_CERTIFICATE=" + "0"*32, "--entrypoint", "/bin/sh",
                         ref, "-ec", 'test "$RELEASE_SHA" = "$1" && '
                         'printf "%s  /app/src/server.js\\n%s  /app/src/rtc-runtime.js\\n" "$2" "$3" | sha256sum -c - >/dev/null && '
                         'exec node /app/src/server.js --check-rtc-runtime --require-playback-receipts',
                         "sh", head, source["server"], source["loader"])
        finally:
            with placement_check("store"):
                pair.require(host.placement_store(prior["daemon"]) == store, "Post-placement drift")
            after = verify_prior(host, approval, web)
            with placement_check("restart"):
                pair.require(after == before, "Post-placement drift")


if __name__ == "__main__":
    try:
        pair.require(len(sys.argv) == 1, "No command arguments allowed")
        req = receive(sys.stdin.buffer)
        home = Path.home()
        place(home / ".local/share/bili-watch-party-deploy", home / ".config/bili-watch-party/rtc-cache-approvals",
              ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock"], req, WebChannel(req["generation"]))
        send(sys.stdout.buffer, {"generation": req["generation"], "verb": "done"})
    except Exception:
        raise SystemExit("Cache placement incomplete") from None
