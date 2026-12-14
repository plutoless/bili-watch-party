"""Coordinate an operator-provisioned seal-only command. Never enter a writer session."""
import json
import os
from pathlib import Path
import time
import re
import subprocess

from rtc_pair_recovery import VercelPair, digest, private, read, require
from rtc_pair_transport import pinned_ssh, send, receive


class SealReadback(VercelPair):
    """Recheck metadata using the pinned CLI login and markers from the authenticated cache receipt."""
    def __init__(self, plan, custody, cli):
        self.set_scope(plan["prior"]["project"], plan["team"], plan["prior"]["origin"])
        launcher = Path(cli).resolve(strict=True)
        package = json.loads((launcher.parent.parent / "package.json").read_bytes())
        require(package["name"] == "vercel" and package["version"] == "66.6.0" and
                launcher == launcher.parent.parent / package["bin"]["vercel"], "Unexpected Vercel CLI")
        self.cli = str(launcher)
        path = custody / ("cache-placement-" + plan["generation"] + ".json")
        private(path, 0o600)
        data = path.read_bytes()
        require(digest(data) == plan["placementSha256"], "Placement custody mismatch")
        receipt = json.loads(data)
        self.observed = receipt["observed"]
        self.ready = receipt["ready"]
        require(receipt["generation"] == plan["generation"] and receipt["cacheRun"] == plan["cacheRun"] and
                receipt["release"] == plan["candidate"]["release"] and receipt["tree"] == plan["tree"] and
                receipt["team"] == self.team and receipt["web"] == plan["prior"] and
                [e["descriptor"] for e in self.ready] == [plan["candidate"], plan["prior"]], "Foreign READY evidence")
        self.check_time()

    def check_time(self):
        require(type(self.observed) is int and 0 <= time.time() - self.observed < 3600, "Expired READY evidence")

    def request(self, path, *, promote=False):
        self.check_time()
        require(not promote, "Seal is read-only")
        if not path:
            return super().request("")
        require(path in ("/v4/aliases/" + self.domain, "/v9/projects/" + self.project) or re.fullmatch("/v13/deployments/dpl_[A-Za-z0-9]+", path),
                "Unexpected seal metadata request")
        env = dict(PATH=os.environ["PATH"], HOME=os.environ["HOME"], CI="1", VERCEL_TELEMETRY_DISABLED="1")
        return subprocess.run([self.cli, "api", "-X", "GET", "--raw", path + "?teamId=" + self.team],
                              cwd="/", env=env, capture_output=True, check=True, timeout=30).stdout

    def immutable_ready(self, deployment, bypass=""):
        url = self.immutable_url(deployment)
        entry, = [e for e in self.ready if e["descriptor"]["id"] == deployment]
        require(not bypass and entry["url"] == url, "Immutable deployment URL changed")
        return entry["descriptor"]


def seal_remote(generation, prior, candidate, web, bypass, *, placement_sha256, user, host, port, key, known_hosts):
    require(re.fullmatch("[0-9a-f]{64}", generation) and prior["id"] != candidate["id"] and
            all(t["origin"] == web.origin and t["project"] == web.project for t in (prior, candidate)),
            "Invalid seal targets")
    args = pinned_ssh(user, host, port, key, known_hosts, 'python3 -I "$HOME/.local/lib/bili-watch-party/rtc_seal_host.py"')
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          env={"PATH": os.environ["PATH"], "LC_ALL": "C"}) as ssh:
        try:
            send(ssh.stdin, dict(generation=generation, operation="seal", placementSha256=placement_sha256))
            for target in (candidate, prior):
                require(receive(ssh.stdout) == dict(generation=generation, verb="ready", deployment=target["id"]),
                        "Unexpected READY readback")
                require(web.immutable_ready(target["id"], bypass) == target, "Deployment changed")
                send(ssh.stdin, dict(generation=generation, result=target))
            for _ in range(2):
                require(receive(ssh.stdout) == dict(generation=generation, verb="observe") and web.observe() == prior,
                        "Live alias changed")
                send(ssh.stdin, dict(generation=generation, result=prior))
            receipt = receive(ssh.stdout)
            require(set(receipt) == {"generation", "verb", "digest"} and receipt["generation"] == generation and
                    receipt["verb"] == "sealed" and re.fullmatch("[0-9a-f]{64}", receipt["digest"]),
                    "Missing sealed generation")
            ssh.stdin.close()
            require(ssh.stdout.read(1) == b"" and ssh.wait() == 0, "Seal unconfirmed")
            return receipt["digest"]
        finally:
            ssh.stdin.close()
            ssh.stdout.close()


def main():
    from rtc_trial_receipt import require_absent, write_private_bytes
    env = os.environ
    custody = Path(env["SEAL_CUSTODY_DIRECTORY"])
    require(custody.is_absolute() and custody == custody.resolve() and
            not any((p / ".git").exists() for p in (custody, *custody.parents)), "Invalid custody directory")
    private(custody, 0o700)
    plan = read(custody / "seal-request.json")
    require(re.fullmatch("[0-9a-f]{64}", plan["generation"]), "Invalid generation")
    key, pins = custody / "seal-key", custody / "known_hosts"
    private(key, 0o600)
    private(pins, 0o600)
    target = custody / ("sealed-" + plan["generation"] + ".json")
    require_absent(target)
    web = SealReadback(plan, custody, env["VERCEL_CLI"])
    generation = seal_remote(plan["generation"], plan["prior"], plan["candidate"], web,
                             "", placement_sha256=plan["placementSha256"], user=plan["user"], host=plan["host"],
                             port=plan["port"], key=key, known_hosts=pins)
    write_private_bytes(target, json.dumps({"generation": generation, "cache": plan["generation"]}).encode())


if __name__ == "__main__":
    try:
        main()
    except Exception:
        raise SystemExit("Private sealing receipt unavailable") from None
