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
