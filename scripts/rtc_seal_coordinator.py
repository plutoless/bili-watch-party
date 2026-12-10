"""Coordinate an operator-provisioned seal-only command. Never enter a writer session."""
import os
import re
import subprocess

from rtc_pair_recovery import require
from rtc_pair_transport import pinned_ssh, send, receive


def seal_remote(generation, prior, candidate, web, bypass, *, user, host, port, key, known_hosts):
    require(re.fullmatch("[0-9a-f]{64}", generation) and prior["id"] != candidate["id"] and
            all(t["origin"] == web.origin and t["project"] == web.project for t in (prior, candidate)),
            "Invalid seal targets")
    args = pinned_ssh(user, host, port, key, known_hosts, 'python3 -I "$HOME/.local/lib/bili-watch-party/rtc_seal_host.py"')
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          env={"PATH": os.environ["PATH"], "LC_ALL": "C"}) as ssh:
        try:
            send(ssh.stdin, dict(generation=generation, operation="seal"))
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
    import json
    from pathlib import Path
    from rtc_pair_recovery import private, read, VercelPair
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
    web = VercelPair(plan["prior"]["project"], plan["team"], plan["prior"]["origin"], env["VERCEL_TOKEN"])
    generation = seal_remote(plan["generation"], plan["prior"], plan["candidate"], web,
                             env.get("VERCEL_AUTOMATION_BYPASS_SECRET",""), user=plan["user"], host=plan["host"],
                             port=plan["port"], key=key, known_hosts=pins)
    write_private_bytes(target, json.dumps({"generation": generation, "cache": plan["generation"]}).encode())


if __name__ == "__main__":
    try:
        main()
    except Exception:
        raise SystemExit("Private sealing receipt unavailable") from None
