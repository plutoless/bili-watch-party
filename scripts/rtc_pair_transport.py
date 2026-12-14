"""Internal SSH transport for a previously approved RTC pair. No workflow dispatch entry."""
import hashlib
import json
import os
import re
import subprocess
import sys
import time

import rtc_pair_recovery as pair

REMOTE = 'python3 -I "$HOME/.local/lib/bili-watch-party/rtc_pair_host.py"'
OPERATIONS = ("compare", "prepare", "recreate", "promote")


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
        result = self.request("promote", target=target)
        pair.require(result is True, "Web promotion unavailable")


def private_record(directory, pin):
    pair.require(isinstance(pin, str) and re.fullmatch("[0-9a-f]{64}", pin), "Invalid private record pin")
    path = directory / pin
    pair.private(path, 0o600)
    payload = path.read_bytes()
    pair.require(pair.digest(payload) == pin, "Private record digest mismatch")
    return json.loads(payload)


def verify_qualification(directory, plan):
    """Consume the private build and publication receipts selected by the approval custodian."""
    proof = plan["qualification"]
    app = plan["candidate"]["host"]["app"]
    commit = proof["commit"].encode()
    tree = proof["tree"]
    pair.require(re.fullmatch("[0-9a-f]{40}", tree) and commit.startswith(f"tree {tree}\n".encode()) and
                 hashlib.sha1(f"commit {len(commit)}\0".encode() + commit).hexdigest() == app["release"],
                 "Source tree mismatch")
    qualified = private_record(directory, proof["qualified"])
    config = qualified["imageId"]
    identity = {"sourceSha": app["release"], "imageId": config, "manifestSha256": app["manifest"]}
    expected = dict(identity, platform="linux/amd64", uid=1000, positive="accepted", wrongDigest="refused")
    pair.require(all(qualified.get(k) == v for k, v in expected.items()) and
                 qualified.get("playbackReceipts") is True and re.fullmatch("sha256:[0-9a-f]{64}", config)
                 and app["image"] in (config, app["ref"].split("@")[-1])
                 and re.fullmatch("[0-9a-f]{64}", app["manifest"]), "Qualification mismatch")
    published = private_record(directory, proof["published"])
    pair.require(all(published.get(k) == v for k, v in identity.items()) and published.get("imageRef") == app["ref"]
                 and re.fullmatch(r"ghcr\.io/plutoless/bili-watch-party@sha256:[0-9a-f]{64}", app["ref"])
                 and re.fullmatch("[1-9][0-9]{0,14}", published.get("packageId", "")), "Publication mismatch")
    return config


def host_session(root, approval_dir, docker, *, allowed=OPERATIONS, writer=False, direct=None, after_commit=None):
    request = receive(sys.stdin.buffer)
    fields = {"operation", "generation", "release", "tree"} if request.get("operation") == "compare" else {"operation", "generation"}
    if writer:
        fields = fields | {"priorWeb", "candidateWeb"}
    if writer and request.get("operation") == "compare":
        fields.add("apiOrigin")
    # A forward writer must never execute on a host that still compensates on failure.
    wire = request["operation"]
    if wire in ("forward-recreate", "forward-promote"):
        request["operation"] = wire.removeprefix("forward-")
    else:
        pair.require(wire in ("compare", "prepare"), "Unsupported RTC pair operation")
    pair.require(set(request) == fields and request["operation"] in allowed,
                 "Unsupported RTC pair operation")
    generation = request["generation"]
    pair.require(isinstance(generation, str) and re.fullmatch("[0-9a-f]{64}", generation), "Invalid generation")
    # Prepared separately by the admission custodian. No paths, selectors or plan supplied over SSH.
    pair.private(approval_dir, 0o700)
    plan = private_record(approval_dir, generation)
    host = pair.ComposePair(plan["prior"]["host"]["project"], docker, [
        (plan[side]["host"]["caddy"]["directory"], plan[key])
        for side, key in (("prior", "snapshot"), ("candidate", "candidateSnapshot"))], plan.get("recoveryIntent"))
    web = WebChannel(generation)
    op = request["operation"]
    if writer:
        pair.require(request["priorWeb"] == plan["prior"]["web"] and request["candidateWeb"] == plan["candidate"]["web"],
                     "Approved web pair changed")
    if direct is not None:
        approved_generation, head, tree, mode = direct
        pair.require(writer and generation == approved_generation and
                     mode in ("cutover", "owner-main") and
                     re.fullmatch("[0-9a-f]{40}", head) and re.fullmatch("[0-9a-f]{40}", tree) and
                     plan["candidate"]["host"]["app"]["release"] == plan["candidate"]["web"]["release"] == head and
                     plan["qualification"]["tree"] == tree, "Direct release approval mismatch")

    def check_window():
        window = pair.read(approval_dir / "writer-window")
        pair.require(window["generation"] == generation and plan["recoveryIntent"]["exclusiveWriters"] is True
                     and window["exclusiveWriter"] is True and window["idleConfirmed"] is True, "Unapproved window")
        pair.require(window["start"] <= time.time() < window["end"], "Inactive cutover window")

    def authorize():
        if direct is None:
            check_window()
        if op in ("compare", "prepare", "recreate"):
            from rtc_cache_host import verify_prior
            verify_prior(host, {"prior": plan["prior"]["host"], "web": plan["prior"]["web"],
                                "volumes": plan["volumes"], "serviceIds": plan["serviceIds"]}, web)
            pair.require(host.placement_store(plan["prior"]["host"]["daemon"]) == plan["store"], "Store changed")

    guard = authorize if writer else None
    window = check_window if writer and direct is None else None
    if direct and direct[-1] == "owner-main":
        def window():
            pair.require(web.request("current-main") is True, "Main advanced before cutover")
    if op == "compare":
        if writer:
            pair.require(request["apiOrigin"] == plan["stageReceipt"]["apiOrigin"], "Unapproved API origin")
        pair.require(plan["candidate"]["host"]["app"]["release"] == plan["candidate"]["web"]["release"] == request["release"]
                     and plan["qualification"]["tree"] == request["tree"], "Successor revision mismatch")
        # Read the existing writer lock without creating a journal or a lock file.
        with pair.locked(root, shared=True) as (path, _):
            if guard:
                guard()
            config = verify_qualification(approval_dir, plan)
            pair.check_predecessor(plan["prior"], plan["candidate"], plan["snapshot"], host, web, journal=path, compare=True)
            host.rollback_command(plan["candidate"]["host"], plan["candidateSnapshot"])
            host.verify_placed_image(plan["candidate"]["host"], config)
    elif op == "prepare":
        verify_qualification(approval_dir, plan)
        pair.prepare(root, generation, plan["prior"], plan["candidate"], plan["snapshot"], host, web, forward=plan["candidateSnapshot"], guard=guard, window=window)
    elif op == "recreate":
        pair.recreate(root, generation, plan, host, web, lambda: verify_qualification(approval_dir, plan), guard=guard, window=window)
    else:
        def accept():
            receipt = plan["stageReceipt"]
            checks = {key: receipt[key] for key in ("apiOrigin", "webHashes")}
            pair.require(web.request("accept", checks=checks) is True, "Live acceptance failed")
        try:
            pair.transition(root, generation, host, web, guard=guard, window=window,
                            acceptance=accept if writer and op == "promote" else None)
        except pair.AliasFenceRefused:
            send(sys.stdout.buffer, {"generation": generation, "verb": "fence-refused"})
            raise
    done = {"generation": generation, "verb": "done"}
    if op == "promote" and after_commit:
        try:
            done["cleanup"] = after_commit(plan["candidate"]["web"]["release"])
        except Exception:
            # The committed journal already records both verified revisions.
            done["cleanup"] = "failed"
    if writer and op == "compare":
        done["backend"] = plan["prior"]["host"]["app"]["release"]
    send(sys.stdout.buffer, done)


def pinned_ssh(user, host, port, key, known_hosts, command):
    pair.require(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_-]*", user) and
                 re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.:-]*", host) and 1 <= port <= 65535,
                 "Invalid SSH destination")
    return ["ssh", "-T", "-F", "/dev/null", "-p", str(port), "-i", str(key),
            "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=yes",
            "-o", "UserKnownHostsFile=" + str(known_hosts), "-o", "GlobalKnownHostsFile=/dev/null",
            "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", "-o", "ConnectTimeout=10",
            "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", user + "@" + host, command]


class CommittedCleanupError(RuntimeError):
    """The deployment committed before host maintenance failed."""


def coordinate(operation, generation, prior_web, candidate_web, web, *, user, host, port, key, known_hosts, revision=None, writer=False, acceptance=None, api_origin=None, direct_mode=None, current=None):
    pair.require(operation in OPERATIONS and re.fullmatch("[0-9a-f]{64}", generation), "Invalid operation")
    command = REMOTE
    if direct_mode is not None:
        head, tree = revision
        pair.require(writer and direct_mode in ("cutover", "owner-main") and
                     re.fullmatch("[0-9a-f]{40}", head) and re.fullmatch("[0-9a-f]{40}", tree),
                     "Invalid direct release command")
        command = (f'/usr/bin/python3 -IB "$HOME/.local/share/bili-watch-party-deploy/direct-tools/{head}/rtc_pair_host.py" '
                   f'--direct-writer {generation} {head} {tree} {direct_mode}')
    args = pinned_ssh(user, host, port, key, known_hosts, command)
    # SSH receives neither deployment tokens nor arbitrary runner environment/forwarding config.
    with subprocess.Popen(args, stderr=subprocess.DEVNULL if writer or operation == "compare" else None, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          env={"PATH": os.environ["PATH"], "LC_ALL": "C"}) as ssh:
        try:
            wire = "forward-" + operation if operation in ("recreate", "promote") else operation
            request = {"generation": generation, "operation": wire}
            if writer:
                request.update(priorWeb=prior_web, candidateWeb=candidate_web)
            if operation == "compare":
                if writer:
                    request["apiOrigin"] = api_origin
                release, tree = revision
                request.update(release=release, tree=tree)
            send(ssh.stdin, request)
            while True:
                msg = receive(ssh.stdout)
                verb = msg.get("verb")
                if verb == "done" and writer and operation == "promote":
                    summary = msg.pop("cleanup", None)
                    if summary == "failed":
                        pair.require(msg == {"generation": generation, "verb": "done"}, "Unexpected cleanup reply")
                        print(f"Release committed: backend {candidate_web['release']}, web {candidate_web['release']}. "
                              "Artifact cleanup failed; measurements unconfirmed.", flush=True)
                        raise CommittedCleanupError("Post-release cleanup failed")
                    if summary is False or summary is None:
                        print("Release healthy; artifact cleanup unconfirmed. Operational acceptance is pending.")
                    else:
                        fields = {"rootBefore", "rootAfter", "deploymentBefore", "deploymentAfter", "directoriesRemoved",
                                  "imagesRemoved", "archivesRemoved", "pullConfigsRemoved", "directoriesSkipped", "imagesSkipped", "cacheRemoved", "cacheSkipped"}
                        pair.require(isinstance(summary, dict) and set(summary) == fields and all(
                            type(n) is int and (-1 if key == "cacheSkipped" else 0) <= n < 2**64 for key, n in summary.items()), "Invalid cleanup measurement")
                        print("Post-cleanup App healthy, Caddy running; net root bytes reclaimed:",
                              summary["rootAfter"] - summary["rootBefore"], json.dumps(summary, sort_keys=True))
                if verb == "done" and writer and operation == "compare" and "backend" in msg:
                    verified_backend = msg.pop("backend")
                    pair.require(re.fullmatch("[0-9a-f]{40}", verified_backend), "Invalid live revision")
                else:
                    verified_backend = None
                pair.require(msg.get("generation") == generation and
                             set(msg) == ({"verb", "generation", "target"} if verb == "promote" else
                                          {"verb", "generation", "checks"} if verb == "accept" else {"verb", "generation"}), "Unexpected SSH reply")
                if verb == "fence-refused" and operation == "promote":
                    raise pair.AliasFenceRefused("Serving pair unconfirmed")
                if verb == "done":
                    break
                if verb == "current-main":
                    pair.require(direct_mode == "owner-main" and current, "Unexpected source check")
                    current()
                    result = True
                elif verb == "accept":
                    pair.require(writer and operation == "promote" and acceptance, "Unexpected acceptance callback")
                    try:
                        acceptance(msg["checks"])
                        result = True
                    except Exception:
                        result = False
                elif verb == "observe":
                    try:
                        result = web.observe()
                    except Exception as error:
                        if operation == "promote":
                            raise pair.AliasFenceRefused("Web observation unavailable") from error
                        raise
                else:
                    pair.require(verb == "promote" and operation == "promote" and msg["target"] == candidate_web,
                                 "Unexpected web mutation")
                    if direct_mode == "owner-main":
                        current()
                    try:
                        web.promote(msg["target"])
                        result = True
                    except subprocess.CalledProcessError:
                        result = False   # The request may already have reached the provider.
                send(ssh.stdin, {"generation": generation, "result": result})
            ssh.stdin.close()
            pair.require(ssh.wait() == 0, "SSH operation unconfirmed")
            return verified_backend
        finally:
            ssh.stdin.close()
            ssh.stdout.close()
