"""Forward-only managed RTC cutover, called through an approved deployment endpoint.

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
import time
from contextlib import contextmanager
from pathlib import Path


NONCE_LABEL = "org.bili-watch-party.recovery-intent"
PREFIX = "com.docker.compose."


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
        fcntl.flock(fd, fcntl.LOCK_SH if shared else fcntl.LOCK_EX)
        yield root / "rtc-pair.json", fd
    finally:
        os.close(fd)


def read(path):
    private(path, 0o600)
    return json.loads(path.read_bytes())


def digest(data):
    return hashlib.sha256(data).hexdigest()


class ComposePair:
    """Inspect live services and validate their private Compose inputs."""

    def __init__(self, project, docker, snapshots=(), intent=None):
        self.intent = intent
        self.snapshots = snapshots
        self.project = project
        # The release transport supplies the already pinned deployment daemon selector.
        self.docker = docker

    def run(self, *args):
        return subprocess.run([*self.docker, *args], check=True, capture_output=True).stdout

    def serving_app(self, apps, caddy):
        # The extra instance is outside Compose only for the rehearsed CLI and label shape.
        require(self.run("compose", "version", "--short").decode().strip().lstrip("v") in (("2.40.3+ds2-0ubuntu2",) if self.intent else ("5.8.1",)),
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
        if len(apps) > 1:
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

    def inventory(self):
        ids = self.run("ps", "--all", "--no-trunc", "-q", "--filter", "label=" + PREFIX + "project=" + self.project).decode().split()
        require(2 <= len(ids) <= 4 and all(re.fullmatch("[0-9a-f]{64}", cid) for cid in ids), "Ambiguous project inventory")
        items = json.loads(self.run("inspect", *ids))
        require({item["Id"] for item in items} == set(ids), "Project inventory changed")
        return {item["Id"]: item for item in items}

    @staticmethod
    def preview_pin(item, *, legacy=False):
        state = item["State"]
        require(state["Running"] and item["HostConfig"]["NetworkMode"] == "host", "Preview changed")
        mounts = item["Mounts"]
        if not legacy:
            mounts = sorted(mounts, key=lambda mount: mount["Destination"])
        fields = [item[k] for k in ("Id", "Name", "Image", "Config", "HostConfig")]
        return digest(json.dumps([*fields, mounts, item["RestartCount"], state["StartedAt"]], sort_keys=True).encode())

    def original_services(self, inventory, *, healthy):
        remaining = inventory.copy()
        preview = None
        if self.intent.get("preview") is not None:
            pin = self.intent["preview"]
            preview = remaining.pop(pin["id"], None)
            require(preview and (self.preview_pin(preview) == pin["identity"] or
                                 self.preview_pin(preview, legacy=True) == pin["identity"]), "Approved preview changed")
        require(len(remaining) == 2, "Ambiguous live service")
        services = {}
        for item in remaining.values():
            labels = item["Config"]["Labels"]
            service = labels.get(PREFIX + "service")
            require(service in ("app", "caddy") and labels.get(PREFIX + "project") == self.project
                    and item["Name"] == f"/{self.project}-{service}-1" and labels.get(PREFIX + "oneoff") == "False"
                    and labels.get(PREFIX + "container-number") == "1", "Foreign Compose service")
            services[service] = item
        require(set(services) == {"app", "caddy"}, "Ambiguous live service")
        app, caddy = services["app"], services["caddy"]
        if "preview" in self.intent and healthy:
            self.serving_app([app] if preview is None else [app, preview], caddy)
        return app, caddy

    def observe(self, *, unhealthy=None, compare=False):
        if self.intent:
            inventory = self.inventory()
            app, caddy = self.original_services(inventory, healthy=unhealthy is None)
            services = {"app": [app], "caddy": [caddy]}
        else:
            services = {}
            for service in ("app", "caddy"):
                ids = self.run("ps", "--all", "--no-trunc", "-q", "--filter", "label=com.docker.compose.project=" + self.project,
                               "--filter", "label=com.docker.compose.service=" + service).decode().split()
                require(len(ids) == 1 or (compare and service == "app" and len(ids) == 2), "Ambiguous live service")
                services[service] = [json.loads(self.run("inspect", cid))[0] for cid in ids]
            if len(services["app"]) == 2:
                services["app"] = [self.serving_app(services["app"], services["caddy"][0])]
        return self.identify(services, unhealthy)

    def identify(self, services, unhealthy):
        daemon = self.run("info", "--format", "{{.ID}}").decode().strip()
        require(daemon, "Deployment daemon unavailable")
        result = {"daemon": daemon, "project": self.project}
        for service, (item,) in services.items():
            healthy = item["State"]["Status"] == "running" and (
                service != "app" or item["State"].get("Health", {}).get("Status") == "healthy")
            if not healthy:
                require(unhealthy is not None, "Deployment service unhealthy")
                unhealthy.add(service)
            identity = self.service_identity(item, service)
            if service == "caddy":
                self.caddy_identity(services["app"][0], item, identity)
            result[service] = identity
        return result

    def service_identity(self, item, service):
        config = item["Config"]
        labels = config["Labels"]
        env = dict(entry.split("=", 1) for entry in config["Env"])
        require(labels["com.docker.compose.project"] == self.project
                and labels["com.docker.compose.service"] == service, "Unexpected live service")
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
        return identity

    def render_snapshot(self, directory, snapshot):
        path = Path(snapshot["path"])
        private(path.parent, 0o700)
        private(path, 0o600)
        require(digest(path.read_bytes()) == snapshot["sha256"], "Retained Compose snapshot changed")
        if "caddySha256" in snapshot:
            caddyfile = Path(directory) / "Caddyfile"
            require(caddyfile == caddyfile.resolve() and digest(caddyfile.read_bytes()) == snapshot["caddySha256"],
                    "Retained Caddyfile changed")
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
        # NetworkMode records the requested container ID even after an App restart.
        # Read inside each container so the deploy user needs no access to host PID namespaces.
        app_ns = self.run("exec", app_id, "readlink", "/proc/self/ns/net").strip()
        require(re.fullmatch(rb"net:\[[0-9]+\]", app_ns) and
                self.run("exec", caddy["Id"], "readlink", "/proc/self/ns/net").strip() == app_ns and
                self.run("exec", app_id, "readlink", "/proc/self/ns/net").strip() == app_ns,
                "Caddy is outside the serving App network namespace")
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

    def validate_marker(self, candidate, snapshot):
        _, effective = self.render_snapshot(candidate["app"]["directory"], snapshot)
        labels = effective["services"]["app"].get("labels", {})
        if self.intent is None:
            require(NONCE_LABEL not in labels, "Unclaimed candidate intent nonce")
            return
        nonce = self.intent["nonce"]
        require((self.intent.get("exclusiveWriters") is True or self.intent.get("releaseQueue") == "production-release")
                and re.fullmatch("[0-9a-f]{64}", nonce)
                and labels.get(NONCE_LABEL) == nonce, "Candidate intent binding changed")
        require(self.run("compose", "version", "--short").decode().strip().lstrip("v") == "2.40.3+ds2-0ubuntu2",
                "Unqualified replacement lifecycle")

    def placement_store(self, daemon):
        # Match the pinned deployment selector and the store rules of placement_store in release.sh.
        store_format = '{{.ID}}|{{.Driver}}|{{range .DriverStatus}}{{if eq (index . 0) "driver-type"}}{{index . 1}}{{end}}{{end}}'
        store = self.run("info", "--format", store_format).decode().strip()
        ids = {daemon + "|overlay2|": "classic", daemon + "|overlayfs|io.containerd.snapshotter.v1": "containerd"}
        require(store in ids and self.run("version", "--format", "{{.Server.Os}}/{{.Server.Arch}}").strip() == b"linux/amd64",
                "Unsupported placement store")
        return ids[store]

    def verify_placed_image(self, candidate, config):
        app = candidate["app"]
        daemon = candidate["daemon"]
        store = self.placement_store(daemon)
        expected = config if store == "classic" else app["ref"].split("@")[1]
        image, = json.loads(self.run("image", "inspect", app["ref"]))
        require(image["Os"] == "linux" and image["Architecture"] == "amd64" and
                app["ref"] in image["RepoDigests"] and image["Id"] == app["image"] == expected and
                self.placement_store(daemon) == store, "Candidate placement changed")

def verify_previous_run(path, live):
    """Under deploy.lock, admit a fresh approved plan from a known, settled state."""
    if not path.exists():
        return
    record = read(path)
    previous, target = record["prior"], record["candidate"]
    phase = record["phase"]
    mixed = dict(host=target["host"], web=previous["web"])
    # The provider readback waits for outstanding alias operations before it
    # observes the serving deployment. An exited writer may have left either web.
    if phase == "promoting":
        allowed = [mixed, target]
    elif phase == "committed":
        allowed = [target]
    elif phase == "restoring-web":
        allowed = [dict(host=target["host"], web=previous["web"]), previous]
    elif phase == "recreated":
        allowed = [mixed]
    elif phase in ("recreating", "restoring-host"):
        allowed = [previous, dict(host=target["host"], web=previous["web"])]
    elif phase in ("armed", "restored"):
        allowed = [previous]
    else:
        raise RuntimeError("Unknown previous deployment phase")
    require(live in allowed, "Previous deployment state unconfirmed")


def check_predecessor(prior, candidate, snapshot, host, web, *, journal, compare=False):
    verify_previous_run(journal, prior)
    if not journal.exists():
        require(prior["host"]["app"]["release"] == prior["web"]["release"], "Unpaired predecessor")
    require(prior["host"]["caddy"]["directory"] == prior["host"]["app"]["directory"], "Rollback service directories differ")
    require(host.observe(compare=compare) == prior["host"] and web.observe() == prior["web"], "Predecessor drift")
    require(prior["host"]["daemon"] == candidate["host"]["daemon"] and
            prior["host"]["project"] == candidate["host"]["project"], "Deployment target changed")
    require(candidate["host"]["app"]["release"] == candidate["web"]["release"], "Unpaired candidate revision")
    require(prior["web"]["project"] == candidate["web"]["project"] and
            prior["web"]["origin"] == candidate["web"]["origin"] and prior["web"]["id"] != candidate["web"]["id"],
            "Web deployment target changed")
    host.rollback_command(prior["host"], snapshot)
    for name in ("app", "caddy"):
        volumes = lambda service: [m for m in service["mounts"] if m[1] == "volume"]
        require(volumes(prior["host"][name]) == volumes(candidate["host"][name]), "Volume change")


def prepare(root, generation, prior, candidate, snapshot, host, web, *, forward, guard=None, window=None):
    """Persist before backend cutover. The admission caller must authenticate both bound tuples."""
    require(re.fullmatch("[0-9a-f]{64}", generation), "Invalid generation")
    with locked(root) as (path, _):
        if guard:
            guard()
        check_predecessor(prior, candidate, snapshot, host, web, journal=path)
        host.validate_marker(candidate["host"], forward)
        if host.intent:
            require(not (root / ("used-" + host.intent["nonce"])).exists(), "Intent nonce already used")
        if window:
            window()
        durable(path, dict(generation=generation, prior=prior, candidate=candidate, snapshot=snapshot, phase="armed"))


def recreate(root, generation, plan, host, web, qualification, guard=None, window=None):
    with locked(root) as (path, lock_fd):
        if guard:
            guard()
        record = read(path)
        require(record["generation"] == generation, "Stale generation")
        require(record["phase"] == "armed", "Recreate requires armed generation")
        prior, candidate = record["prior"], record["candidate"]
        config = qualification()
        host.rollback_command(prior["host"], record["snapshot"])
        args = host.rollback_command(candidate["host"], plan["candidateSnapshot"])
        host.verify_placed_image(candidate["host"], config)
        require(host.observe() == prior["host"] and web.observe() == prior["web"], "Predecessor drift")
        host.validate_marker(candidate["host"], plan["candidateSnapshot"])
        if host.intent:
            nonce = host.intent["nonce"]
            app, caddy = host.original_services(host.inventory(), healthy=True)
            require(host.identify({"app": [app], "caddy": [caddy]}, None) == prior["host"], "Predecessor changed")
            require(app["Config"]["Labels"].get(NONCE_LABEL) != nonce, "Reused predecessor nonce")
            # All writers cooperate with deploy.lock. Keep this claim across journal retirement.
            claim = root / ("used-" + nonce)
            require(not claim.exists(), "Intent nonce already used")
            durable(claim, generation)
        record["phase"] = "recreating"
        durable(path, record)
        if window:
            window()
        # Keep the lock across host endpoint loss until the in-flight Compose command exits.
        subprocess.run([*host.docker, *args, "up", "-d", "--no-build", "--pull", "never", "--force-recreate",
                        "--wait", "--wait-timeout", "60", "--no-deps", "app", "caddy"],
                       check=True, capture_output=True, pass_fds=(lock_fd,))
        require(host.observe() == candidate["host"] and web.observe() == prior["web"], "Recreate unverified")
        record["phase"] = "recreated"
        durable(path, record)


class AliasFenceRefused(RuntimeError):
    """The live release identity could not be verified."""


def await_alias(web, target, previous, verify_host, *, reads=5):
    """Poll reads only while both the assignment and marker belong to the sealed pair."""
    for attempt in range(reads):
        try:
            observed = web.observe()
            stable = verify_host()
        except Exception as error:
            raise AliasFenceRefused("Pair observation unavailable") from error
        if not stable:
            raise AliasFenceRefused("Serving host changed")
        if observed == target:
            return
        if not (isinstance(observed, dict) and observed.get("id") in (target["id"], previous["id"])
                and observed.get("release") in (target["release"], previous["release"])
                and observed == dict(target, id=observed["id"], release=observed["release"])):
            raise AliasFenceRefused("Foreign web observation")
        if attempt + 1 < reads:
            time.sleep(2)
    raise AliasFenceRefused("Promotion outcome unresolved")


def transition(root, generation, host, web, *, guard=None, window=None, acceptance=None):
    with locked(root) as (path, _):
        if guard:
            guard()
        record = read(path)
        require(record["generation"] == generation, "Stale generation")
        require(record["phase"] == "recreated" and host.observe() == record["candidate"]["host"]
                and web.observe() == record["prior"]["web"], "Promotion fence changed")
        if window:
            window()
        record["phase"] = "promoting"
        durable(path, record)
        if window:
            try:
                window()
            except Exception:
                record["phase"] = "recreated"  # No provider request was sent.
                durable(path, record)
                raise
        web.promote(record["candidate"]["web"])
        await_alias(web, record["candidate"]["web"], record["prior"]["web"],
                    lambda: host.observe() == record["candidate"]["host"])
        if acceptance:
            acceptance()
            await_alias(web, record["candidate"]["web"], record["prior"]["web"],
                        lambda: host.observe() == record["candidate"]["host"], reads=1)
        record["phase"] = "committed"
        durable(path, record)


class VercelPair:
    """Use project-scoped READY deployment identity and the public release marker as the web fence."""

    def __init__(self, project, team, origin, token):
        self.set_scope(project, team, origin)
        require(token and all(c.isalnum() or c in "-_." for c in token), "Invalid bearer credential")
        self.token = token

    def set_scope(self, project, team, origin):
        from urllib.parse import urlsplit
        site = urlsplit(origin)
        require(site.scheme == "https" and site.hostname == site.netloc and not site.path and
                not site.query and not site.fragment and re.fullmatch(r"[\w.-]+", site.netloc),
                "Invalid web origin")
        require(re.fullmatch(r"prj_[\w-]+", project) and re.fullmatch(r"team_[\w-]+", team),
                "Invalid Vercel scope")
        self.project, self.team, self.origin, self.domain = project, team, origin, site.netloc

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
            # Read the status without exposing a provider error body in logs.
            args.remove("--fail")
            args += ["-H", "Content-Type: application/json", "--data", "{}",
                     "-o", os.devnull, "--write-out", "%{http_code}"]
            status = subprocess.run([*args, url], input=headers.encode(), check=True, capture_output=True).stdout
            require(re.fullmatch(rb"2[0-9]{2}", status), "Promotion outcome unconfirmed")
            return b""
        return subprocess.run([*args, url], input=headers.encode(), check=True, capture_output=True).stdout

    def observe(self):
        # Vercel can accept a promotion before updating the public alias. Wait
        # for the provider operation before treating either deployment as live.
        for attempt in range(25):
            project = json.loads(self.request("/v9/projects/" + self.project))
            require(project["id"] == self.project and not project.get("rollingRelease"),
                    "Project promotion state unconfirmed")
            request = project.get("lastAliasRequest")
            if request is None or request["jobStatus"] in ("succeeded", "failed", "skipped"):
                break
            require(request["jobStatus"] in ("pending", "in-progress") and attempt < 24,
                    "Project promotion still active or unconfirmed")
            time.sleep(5)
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

    def immutable_url(self, deployment):
        require(re.fullmatch("dpl_[A-Za-z0-9]+", deployment), "Invalid deployment ID")
        info = json.loads(self.request("/v13/deployments/" + deployment))
        require(info["id"] == deployment and info["projectId"] == self.project and info["readyState"] == "READY"
                and info["target"] == "production" and re.fullmatch(r"[a-zA-Z0-9-]+\.vercel\.app", info["url"]),
                "Immutable deployment unavailable")
        return "https://" + info["url"] + "/"

    def immutable_ready(self, deployment, bypass="", *, with_url=False):
        url = self.immutable_url(deployment)
        require(re.fullmatch("[A-Za-z0-9_.-]*", bypass), "Invalid bypass credential")
        headers = ('header = "x-vercel-protection-bypass: ' + bypass + '"\n').encode() if bypass else b""
        body = subprocess.run(["curl", "--disable", "--silent", "--fail", "--proto", "=https", "--max-time", "20",
                               "--config", "-", "--write-out", "\n%{http_code}", url], input=headers,
                              check=True, capture_output=True).stdout
        body, _, status = body.rpartition(b"\n")
        require(status == b"200", "Immutable marker response unavailable")
        markers = re.findall(rb'<meta name="watch-release" content="([0-9a-f]{40})">', body)
        require(len(markers) == 1, "Missing immutable web marker")
        descriptor = dict(id=deployment, release=markers[0].decode(), project=self.project, origin=self.origin)
        return {"url": url, "descriptor": descriptor} if with_url else descriptor

    def promote(self, target):
        require(target["project"] == self.project and target["origin"] == self.origin and
                re.fullmatch("dpl_[A-Za-z0-9]+", target["id"]), "Unexpected promotion target")
        self.request("/v10/projects/" + self.project + "/promote/" + target["id"], promote=True)
