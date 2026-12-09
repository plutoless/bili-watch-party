"""Internal SSH transport for a previously approved RTC pair. No workflow dispatch entry."""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

import rtc_pair_recovery as pair

REMOTE = 'python3 -I "$HOME/.local/lib/bili-watch-party/rtc_pair_host.py"'
OPERATIONS = ("prepare", "promote", "recover")


def send(stream, data):
    stream.write(json.dumps(data, separators=(",", ":")).encode() + b"\n")
    stream.flush()


def receive(stream):
    line = stream.readline(4097)
    pair.require(line.endswith(b"\n") and len(line) <= 4096, "Incomplete SSH frame")
    data = json.loads(line)
    pair.require(isinstance(data, dict), "Invalid SSH frame")
    return data


class WebChannel:
    def __init__(self, generation):
        self.generation = generation

    def request(self, verb, **fields):
        send(sys.stdout.buffer, {"generation": self.generation, "verb": verb, **fields})
        reply = receive(sys.stdin.buffer)
        pair.require(set(reply) == {"generation", "result"} and reply["generation"] == self.generation,
                     "Web reply unavailable")
        return reply["result"]

    def observe(self):
        return self.request("observe")

    def promote(self, target):
        pair.require(self.request("promote", target=target) is True, "Web promotion unavailable")


def host_session(root, approval_dir, docker):
    request = receive(sys.stdin.buffer)
    pair.require(set(request) == {"operation", "generation"} and request["operation"] in OPERATIONS,
                 "Unsupported RTC pair operation")
    generation = request["generation"]
    pair.require(isinstance(generation, str) and re.fullmatch("[0-9a-f]{64}", generation), "Invalid generation")
    # Prepared separately by the admission custodian. No paths, selectors or plan supplied over SSH.
    pair.private(approval_dir, 0o700)
    path = approval_dir / generation
    pair.private(path, 0o600)
    payload = path.read_bytes()
    pair.require(pair.digest(payload) == generation, "Private intent digest mismatch")
    plan = json.loads(payload)
    host = pair.ComposePair(plan["prior"]["host"]["project"], docker)
    web = WebChannel(generation)
    op = request["operation"]
    if op == "prepare":
        pair.prepare(root, generation, plan["prior"], plan["candidate"], plan["snapshot"], host, web)
    else:
        pair.transition(root, generation, host, web, recovery=op == "recover")
    send(sys.stdout.buffer, {"generation": generation, "verb": "done"})


def coordinate(operation, generation, prior_web, candidate_web, web, *, user, host, port, key, known_hosts):
    pair.require(operation in OPERATIONS and re.fullmatch("[0-9a-f]{64}", generation), "Invalid operation")
    pair.require(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_-]*", user) and
                 re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.:-]*", host) and 1 <= port <= 65535,
                 "Invalid SSH destination")
    args = ["ssh", "-T", "-F", "/dev/null", "-p", str(port), "-i", str(key),
            "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=yes",
            "-o", "UserKnownHostsFile=" + str(known_hosts), "-o", "GlobalKnownHostsFile=/dev/null",
            "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", "-o", "ConnectTimeout=10",
            "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", user + "@" + host, REMOTE]
    # SSH receives neither deployment tokens nor arbitrary runner environment/forwarding config.
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          env={"PATH": os.environ["PATH"], "LC_ALL": "C"}) as ssh:
        try:
            send(ssh.stdin, {"generation": generation, "operation": operation})
            while True:
                msg = receive(ssh.stdout)
                verb = msg.get("verb")
                pair.require(msg.get("generation") == generation and
                             set(msg) == ({"verb", "generation", "target"} if verb == "promote" else
                                          {"verb", "generation"}), "Unexpected SSH reply")
                if verb == "done":
                    break
                if verb == "observe":
                    result = web.observe()
                else:
                    targets = [prior_web, candidate_web] if operation == "promote" else [prior_web]
                    pair.require(verb == "promote" and operation != "prepare" and msg["target"] in targets,
                                 "Unexpected web mutation")
                    try:
                        web.promote(msg["target"])
                        result = True
                    except subprocess.CalledProcessError:
                        result = False  # Host reconciles the observed alias under its original lock.
                send(ssh.stdin, {"generation": generation, "result": result})
            ssh.stdin.close()
            pair.require(ssh.wait() == 0, "SSH operation unconfirmed")
        finally:
            ssh.stdin.close()
            ssh.stdout.close()
