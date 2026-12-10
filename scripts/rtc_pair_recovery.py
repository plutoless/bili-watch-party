"""RTC-on release compensation; internal primitive, with no admission or dispatch entry point.

The caller supplies authenticated release commands on the same protected deployment host.
All writers must share deploy.lock and the web alias must have a single writer.
"""
import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess
import tempfile
from contextlib import contextmanager
from pathlib import Path


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def private(path, mode):
    info = path.lstat()
    require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == mode and
            (stat.S_ISDIR(info.st_mode) if mode == 0o700 else stat.S_ISREG(info.st_mode)),
            "Untrusted recovery storage")


def durable(path, data):
    fd, temp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "w") as out:
            json.dump(data, out, sort_keys=True)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        Path(temp).unlink(missing_ok=True)


@contextmanager
def locked(root, *, shared=False):
    private(root, 0o700)
    flags = os.O_RDONLY if shared else os.O_CREAT | os.O_RDWR
    fd = os.open(root / "deploy.lock", os.O_NOFOLLOW | flags, 0o600)
    try:
        require(stat.S_ISREG(os.fstat(fd).st_mode), "Invalid deployment lock")
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB if shared else fcntl.LOCK_EX)
        yield root / "rtc-pair.json", fd
    finally:
        os.close(fd)


def read(path):
    private(path, 0o600)
    return json.loads(path.read_bytes())


def digest(data):
    return hashlib.sha256(data).hexdigest()


class ComposePair:
    """Inspect both live services and restore a previously captured private Compose snapshot."""

    def __init__(self, project, docker, snapshots=()):
        self.snapshots = snapshots
        self.project = project
        # The release transport supplies the already pinned deployment daemon selector.
        self.docker = docker

    def run(self, *args):
        return subprocess.run([*self.docker, *args], check=True, capture_output=True).stdout

    def serving_app(self, apps, caddy):
        # The extra instance is outside Compose only for the rehearsed CLI and label shape.
        require(self.run("compose", "version", "--short").decode().strip().lstrip("v") == "5.8.1",
                "Unqualified Compose preview isolation")
        prefix = "com.docker.compose."

        def owned(item, service):
            labels = item["Config"]["Labels"]
            return (labels.get(prefix + "project") == self.project and labels.get(prefix + "service") == service
                    and labels.get(prefix + "oneoff") == "False" and labels.get(prefix + "container-number") == "1"
                    and labels.get(prefix + "project.working_dir") and labels.get(prefix + "project.config_files")
                    and re.fullmatch("[0-9a-f]{64}", labels.get(prefix + "config-hash", "")))

        candidates = [item for item in apps if owned(item, "app")]
        require(len(candidates) == 1 and owned(caddy, "caddy"), "Ambiguous Compose ownership")
        app, = candidates
        preview, = [item for item in apps if item is not app]
        labels = {k: v for k, v in preview["Config"]["Labels"].items() if k.startswith(prefix)}
        require(set(labels) == {prefix + k for k in ("project", "service", "version")}
                and labels[prefix + "project"] == self.project and labels[prefix + "service"] == "app"
                and preview["HostConfig"]["NetworkMode"] == "host", "Unexpected additional App")
        inherited = json.loads(self.run("image", "inspect", "--format", "{{json .Config.Labels}}", preview["Image"]))
        require(all(inherited.get(k) == v for k, v in labels.items()), "Additional App labels are not inherited")
        require(not ({m["Source"] for m in preview["Mounts"] if m.get("Source")} &
                     {m["Source"] for item in (app, caddy) for m in item["Mounts"] if m.get("Source")}),
                "Additional App shares a deployment mount")
        require(caddy["HostConfig"]["NetworkMode"] == "container:" + app["Id"], "Ambiguous serving namespace")
        upstreams = json.loads(self.run("exec", caddy["Id"], "wget", "-T", "3", "-qO-",
                                        "http://127.0.0.1:2019/reverse_proxy/upstreams"))
        require([entry["address"] for entry in upstreams] == ["127.0.0.1:3000"], "Ambiguous serving upstream")
        return app

    def observe(self, *, unhealthy=None, compare=False):
        daemon = self.run("info", "--format", "{{.ID}}").decode().strip()
        require(daemon, "Deployment daemon unavailable")
        result = {"daemon": daemon, "project": self.project}
        services = {}
        for service in ("app", "caddy"):
            ids = self.run("ps", "--all", "--no-trunc", "-q", "--filter", "label=com.docker.compose.project=" + self.project,
                           "--filter", "label=com.docker.compose.service=" + service).decode().split()
            require(len(ids) == 1 or (compare and service == "app" and len(ids) == 2), "Ambiguous live service")
            services[service] = [json.loads(self.run("inspect", cid))[0] for cid in ids]
        if len(services["app"]) == 2:
            services["app"] = [self.serving_app(services["app"], services["caddy"][0])]
        for service, (item,) in services.items():
            config = item["Config"]
            labels = config["Labels"]
            env = dict(entry.split("=", 1) for entry in config["Env"])
            require(labels["com.docker.compose.project"] == self.project
                    and labels["com.docker.compose.service"] == service, "Unexpected live service")
            healthy = item["State"]["Status"] == "running" and (
                service != "app" or item["State"].get("Health", {}).get("Status") == "healthy")
            if not healthy:
                require(unhealthy is not None, "Deployment service unhealthy")
                unhealthy.add(service)
            mounts = sorted((m["Destination"], m["Type"], m.get("Name") or m.get("Source", ""), m["RW"])
                            for m in item["Mounts"])
            require(any(dst == "/data" and kind == "volume" and rw for dst, kind, _, rw in mounts),
                    "Persistent data volume unavailable")
            identity = {"image": item["Image"], "ref": config["Image"], "mounts": [list(m) for m in mounts],
                        "directory": labels["com.docker.compose.project.working_dir"],
                        "config": labels["com.docker.compose.config-hash"],
                        "environment": digest(json.dumps(sorted(config["Env"])).encode())}
            if service == "app":
                require(env.get("BILI_RTC_RUNTIME") == "owned" and
                        re.fullmatch("[0-9a-f]{64}", env.get("BILI_RTC_RUNTIME_SHA256", "")) and
                        item["Path"] == "node" and item["Args"] == ["/app/src/server.js"] and
                        all(dst not in ("/", "/opt", "/opt/bili-rtc") and not dst.startswith("/opt/bili-rtc/")
                            for dst, *_ in mounts), "Owned RTC App verification failed")
                identity.update(release=env["RELEASE_SHA"], manifest=env["BILI_RTC_RUNTIME_SHA256"])
            else:
                self.caddy_identity(services["app"][0], item, identity)
            result[service] = identity
        return result

    def render_snapshot(self, directory, snapshot):
        path = Path(snapshot["path"])
        private(path.parent, 0o700)
        private(path, 0o600)
        require(digest(path.read_bytes()) == snapshot["sha256"], "Retained Compose snapshot changed")
        args = ("compose", "--project-name", self.project, "--project-directory", directory,
                "-f", str(path))
        # The retained fully rendered config contains immutable images and private environment values.
        # Re-render so interpolation or a different CLI cannot silently change what will be applied.
        rendered = self.run(*args, "config", "--format", "json")
        effective = json.loads(rendered)
        require(digest(rendered) == snapshot["effective"],
                "Effective rollback configuration changed")
        return args, effective

    def caddy_identity(self, app, caddy, identity):
        directory = identity["directory"]
        snapshots = [snapshot for source, snapshot in self.snapshots if source == directory]
        mode = caddy["HostConfig"]["NetworkMode"]
        if not mode.startswith("container:"):
            return
        app_id = app["Id"]
        require(re.fullmatch("[0-9a-f]{64}", app_id) and mode == "container:" + app_id, "Foreign Caddy namespace")
        override = json.dumps({"services": {"caddy": {"network_mode": mode}}}).encode()
        matches = set()
        for snapshot in snapshots:
            args, effective = self.render_snapshot(directory, snapshot)
            if effective["services"]["caddy"].get("network_mode") != "service:app":
                continue
            resolved = subprocess.run([*self.docker, *args, "-f", "-", "config", "--hash", "caddy"],
                                      input=override, capture_output=True, check=True).stdout.decode().split()
            if resolved == ["caddy", identity["config"]]:
                logical = self.run(*args, "config", "--hash", "caddy").decode().split()
                require(len(logical) == 2 and logical[0] == "caddy" and re.fullmatch("[0-9a-f]{64}", logical[1]),
                        "Unknown logical Caddy configuration")
                matches.add(logical[1])
        require(len(matches) == 1, "Unknown or ambiguous resolved Caddy configuration")
        identity["config"], = matches
        identity["namespace"] = "service:app"

    def rollback_command(self, prior, snapshot):
        require(prior["caddy"]["directory"] == prior["app"]["directory"], "Rollback service directories differ")
        args, effective = self.render_snapshot(prior["app"]["directory"], snapshot)
        require(set(effective["services"]) == {"app", "caddy"}, "Unexpected rollback services")
        network = effective["services"]["caddy"].get("network_mode", "")
        require(not network.startswith(("container:", "service:")) or network == "service:app", "Unknown Caddy namespace")
        require((network == "service:app") == (prior["caddy"].get("namespace") == "service:app"),
                "Caddy namespace identity changed")
        for name in ("app", "caddy"):
            ref = effective["services"][name]["image"]
            require(ref == prior[name]["ref"] and
                    self.run("image", "inspect", "--format", "{{.Id}}", ref).decode().strip() == prior[name]["image"],
                    "Retained image changed")
            service = effective["services"][name]
            hashes = self.run(*args, "config", "--hash", name).decode().split()
            require(hashes == [name, prior[name]["config"]], "Compose service configuration changed")
            mounts = []
            for mount in service.get("volumes", []):
                source = mount["source"]
                if mount["type"] == "volume":
                    source = effective["volumes"][source]["name"]
                mounts.append([mount["target"], mount["type"], source, not mount.get("read_only", False)])
            prior_mounts = [m for m in prior[name]["mounts"] if m[1] != "tmpfs"]
            require(sorted(mounts) == prior_mounts, "Rollback mounts changed")
            defaults = json.loads(self.run("image", "inspect", "--format", "{{json .Config.Env}}", ref))
            environment = dict(entry.split("=", 1) for entry in defaults or [])
            environment.update({key: value.replace("$$", "$") for key, value in service.get("environment", {}).items()})
            entries = sorted(key + "=" + val for key, val in environment.items())
            require(digest(json.dumps(entries).encode()) == prior[name]["environment"],
                    "Rollback environment changed")
        app = effective["services"]["app"]
        require(app["environment"]["BILI_RTC_RUNTIME"] == "owned" and
                app["environment"]["BILI_RTC_RUNTIME_SHA256"] == prior["app"]["manifest"],
                "Rollback RTC configuration changed")
        return args

    def verify_placed_image(self, candidate, config):
        # Match the pinned deployment selector and the store rules of placement_store in release.sh.
        store_format = '{{.ID}}|{{.Driver}}|{{range .DriverStatus}}{{if eq (index . 0) "driver-type"}}{{index . 1}}{{end}}{{end}}'
        store = self.run("info", "--format", store_format).decode().strip()
        app = candidate["app"]
        daemon = candidate["daemon"]
        ids = {daemon + "|overlay2|": config, daemon + "|overlayfs|io.containerd.snapshotter.v1": app["ref"].split("@")[1]}
        require(store in ids and self.run("version", "--format", "{{.Server.Os}}/{{.Server.Arch}}").strip() == b"linux/amd64",
                "Unsupported placement store")
        image, = json.loads(self.run("image", "inspect", app["ref"]))
        require(image["Os"] == "linux" and image["Architecture"] == "amd64" and
                app["ref"] in image["RepoDigests"] and image["Id"] == app["image"] == ids[store] and
                self.run("info", "--format", store_format).decode().strip() == store, "Candidate placement changed")

    def restore(self, prior, snapshot):
        args = self.rollback_command(prior, snapshot)
        self.run(*args, "up", "-d", "--no-build", "--pull", "never", "--force-recreate", "--wait",
                 "--wait-timeout", "60")


def check_predecessor(prior, candidate, snapshot, host, web, *, compare=False):
    require(prior["host"]["caddy"]["directory"] == prior["host"]["app"]["directory"], "Rollback service directories differ")
    require(host.observe(compare=compare) == prior["host"] and web.observe() == prior["web"], "Predecessor drift")
    require(prior["host"]["daemon"] == candidate["host"]["daemon"] and
            prior["host"]["project"] == candidate["host"]["project"], "Deployment target changed")
    for side in (prior, candidate):
        require(side["host"]["app"]["release"] == side["web"]["release"], "Unpaired revision")
    require(prior["web"]["project"] == candidate["web"]["project"] and
            prior["web"]["origin"] == candidate["web"]["origin"] and prior["web"]["id"] != candidate["web"]["id"],
            "Web deployment target changed")
    host.rollback_command(prior["host"], snapshot)
    for name in ("app", "caddy"):
        volumes = lambda service: [m for m in service["mounts"] if m[1] == "volume"]
        require(volumes(prior["host"][name]) == volumes(candidate["host"][name]), "Volume change")


def prepare(root, generation, prior, candidate, snapshot, host, web):
    """Persist before backend cutover. The admission caller must authenticate both bound tuples."""
    require(re.fullmatch("[0-9a-f]{64}", generation), "Invalid generation")
    with locked(root) as (path, _):
        require(not path.exists(), "Existing generation requires explicit retirement")
        check_predecessor(prior, candidate, snapshot, host, web)
        durable(path, dict(generation=generation, prior=prior, candidate=candidate, snapshot=snapshot, phase="armed"))


def recreate(root, generation, plan, host, web, qualification):
    with locked(root) as (path, lock_fd):
        record = read(path)
        require(record["generation"] == generation, "Stale generation")
        require(record["phase"] == "armed", "Recreate requires armed generation")
        prior, candidate = record["prior"], record["candidate"]
        config = qualification()
        host.rollback_command(prior["host"], record["snapshot"])
        args = host.rollback_command(candidate["host"], plan["candidateSnapshot"])
        host.verify_placed_image(candidate["host"], config)
        require(host.observe() == prior["host"] and web.observe() == prior["web"], "Predecessor drift")
        record["phase"] = "recreating"
        durable(path, record)
        try:
            # Keep the lock across host endpoint loss until the in-flight Compose command exits.
            subprocess.run([*host.docker, *args, "up", "-d", "--no-build", "--pull", "never", "--force-recreate",
                            "--wait", "--wait-timeout", "60", "--no-deps", "app", "caddy"],
                           check=True, capture_output=True, pass_fds=(lock_fd,))
            require(host.observe() == candidate["host"] and web.observe() == prior["web"], "Recreate unverified")
        except Exception:
            recover_locked(path, record, host, web)
            raise
        record["phase"] = "recreated"
        durable(path, record)


def recover_locked(path, record, host, web):
    prior, candidate = record["prior"], record["candidate"]
    unhealthy = set()
    compensating = record["phase"] in ("recreating", "restoring-host")
    observed_health = unhealthy if compensating or record["phase"] == "recreated" else None
    live = host.observe(unhealthy=observed_health)
    alias = web.observe()
    known_host = live in (prior["host"], candidate["host"])
    if record["phase"] == "armed":
        require(live == prior["host"] and alias == prior["web"], "Predecessor drift")
    if record["phase"] == "recreated":
        require(live == candidate["host"] and alias == prior["web"], "Recreated pair drift")
    if compensating:
        require(alias == prior["web"], "Web changed during host restoration")
        known_host = all(value in (prior["host"][key], candidate["host"][key]) for key, value in live.items())
    require(known_host and alias in (prior["web"], candidate["web"]),
            "Foreign deployment state")
    if record["phase"] == "restored":
        require(live == prior["host"] and alias == prior["web"], "Completed generation drift")
        return
    require(record["phase"] in ("armed", "recreating", "recreated", "promoting", "restoring-web", "restoring-host"), "Generation is closed")
    # Before a candidate alias is observed a timed-out promotion can still commit.
    require(record["phase"] != "promoting" or alias == candidate["web"], "Promotion outcome unresolved")
    if record["phase"] != "restoring-host":
        if record["phase"] not in ("recreating", "recreated"):
            record["phase"] = "restoring-web"
            durable(path, record)
        if alias != prior["web"]:
            web.promote(prior["web"])
        require(web.observe() == prior["web"] and host.observe(unhealthy=observed_health) == live, "Restore fence changed")
        record["phase"] = "restoring-host"
        durable(path, record)
    if unhealthy or live != prior["host"]:
        host.restore(prior["host"], record["snapshot"])
    require(host.observe() == prior["host"] and web.observe() == prior["web"], "Pair recovery unverified")
    record["phase"] = "restored"
    durable(path, record)


def transition(root, generation, host, web, *, recovery):
    with locked(root) as (path, _):
        record = read(path)
        require(record["generation"] == generation, "Stale generation")
        if recovery:
            return recover_locked(path, record, host, web)
        require(record["phase"] == "recreated" and host.observe() == record["candidate"]["host"]
                and web.observe() == record["prior"]["web"], "Promotion fence changed")
        record["phase"] = "promoting"
        durable(path, record)
        try:
            web.promote(record["candidate"]["web"])
            require(web.observe() == record["candidate"]["web"] and host.observe() == record["candidate"]["host"],
                    "Promoted pair unverified")
        except Exception:
            recover_locked(path, record, host, web)
            raise
        record["phase"] = "committed"
        durable(path, record)


class VercelPair:
    """Use project-scoped READY deployment identity and the public release marker as the web fence."""

    def __init__(self, project, team, origin, token):
        from urllib.parse import urlsplit
        site = urlsplit(origin)
        require(site.scheme == "https" and site.hostname == site.netloc and not site.path and
                not site.query and not site.fragment and re.fullmatch(r"[\w.-]+", site.netloc),
                "Invalid web origin")
        require(re.fullmatch(r"prj_[\w-]+", project) and re.fullmatch(r"team_[\w-]+", team),
                "Invalid Vercel scope")
        self.project, self.team, self.origin, self.domain = project, team, origin, site.netloc
        require(token and all(c.isalnum() or c in "-_." for c in token), "Invalid bearer credential")
        self.token = token

    def request(self, path, *, promote=False):
        args = ["curl", "--disable", "--silent", "--fail", "--proto", "=https", "--max-time", "20"]
        if path:
            args += ["--config", "-"]
            url = "https://api.vercel.com" + path + "?teamId=" + self.team
            headers = 'header = "Authorization: Bearer ' + self.token + '"\n'
        else:
            url, headers = self.origin + "/", ""
            args += ["-H", "Cache-Control: no-cache"]
        if promote:
            args += ["-H", "Content-Type: application/json", "--data", "{}"]
        return subprocess.run([*args, url], input=headers.encode(), check=True, capture_output=True).stdout

    def observe(self):
        alias = json.loads(self.request("/v4/aliases/" + self.domain))
        deployment = alias["deploymentId"]
        require(alias["projectId"] == self.project and re.fullmatch("dpl_[A-Za-z0-9]+", deployment),
                "Unexpected alias")
        info = json.loads(self.request("/v13/deployments/" + deployment))
        require(info["id"] == deployment and info["projectId"] == self.project and info["readyState"] == "READY"
                and info["target"] == "production", "Deployment unavailable")
        markers = re.findall(rb'<meta name="watch-release" content="([0-9a-f]{40})">', self.request(""))
        require(len(markers) == 1, "Missing web revision")
        return dict(id=deployment, release=markers[0].decode(), project=self.project, origin=self.origin)

    def promote(self, target):
        require(target["project"] == self.project and target["origin"] == self.origin and
                re.fullmatch("dpl_[A-Za-z0-9]+", target["id"]), "Unexpected promotion target")
        self.request("/v10/projects/" + self.project + "/promote/" + target["id"], promote=True)
