"""Prepare a private direct release and accept only read-only host callbacks before writer admission."""
import base64
import hashlib
import json
import os
import re
import subprocess
import sys

from rtc_cache_host import PLACEMENT_PHASES
from rtc_direct_predecessor import COMPOSE_FILES
from rtc_pair_recovery import require
from rtc_pair_transport import pinned_ssh, receive, send
from rtc_publication_receipt import validated


def observed_prior(web, prior):
    try:
        result = web.observe()
        require(result == prior, "Live predecessor changed")
        return result
    except Exception:
        print("Direct preparation: official alias readback failed", file=sys.stderr)
        raise


def prepare(env, approval, head, tree, web, current, *, key, pins):
    prior, candidate = approval["prior"], approval["candidate"]
    run = env["GITHUB_RUN_ID"]
    require(re.fullmatch("[1-9][0-9]{0,19}", run) and re.fullmatch("[0-9a-f]{40}", prior["release"]) and
            candidate["release"] == head and prior["id"] != candidate["id"],
            "Unapproved predecessor")
    observed_prior(web, prior)
    raw = env["STAGE_APPROVAL"].encode()
    stage = approval["stage"]
    metadata = json.loads(raw)
    require(hashlib.sha256(raw).hexdigest() == stage["approvalSha256"] and stage["candidate"] == candidate["id"] and
            stage["prior"] == prior["id"] and stage["head"] == head and stage["tree"] == tree and
            metadata["target"]["VERCEL_ORG_ID"] == web.team, "Unbound stage")
    validated({"head": head}, [base64.b64decode(metadata[k], validate=True) for k in ("build","publication")])
    def blob_hash(revision, path):
        return hashlib.sha256(subprocess.check_output(["git","show",revision+":"+path])).hexdigest()
    caddy_hash = blob_hash(prior["release"], "Caddyfile")
    require(caddy_hash == blob_hash(head, "Caddyfile"), "Direct release cannot change the Caddy configuration")
    credential = env["CACHE_CREDENTIAL"]
    reader = "plutoless" if credential == "publisher" else env["GHCR_PULL_USERNAME"]
    require(credential in ("reader", "publisher") and approval["credential"] == credential and
            approval["reader"] == reader and env["CACHE_TOKEN"], "Unapproved package credential")
    frame = dict(reader=reader, credential=credential, stage=stage, approval=base64.b64encode(raw).decode(), prior=prior, candidate=candidate,
                 composeHashes={"Caddyfile": caddy_hash, **{k:blob_hash(prior["release"],k) for k in COMPOSE_FILES}},
                 serverHashes={k:blob_hash(head,path) for k,path in (("server","src/server.js"),("loader","src/rtc-runtime.js"))},
                 commit=subprocess.check_output(["git","cat-file","commit",head]).decode(), token=env["CACHE_TOKEN"])
    owner_release = env.get("WRITER_MODE") == "owner-main"
    if owner_release:
        frame["configurePrivateSources"] = True
    current()
    cmd = f'/usr/bin/python3 -IB "$HOME/.local/share/bili-watch-party-deploy/direct-tools/{head}/rtc_direct_predecessor.py" {head} {tree} {run}'
    args = pinned_ssh(env["DEPLOY_SSH_USER"],env["DEPLOY_SSH_HOST"],int(env["DEPLOY_SSH_PORT"] or 22),key,pins,cmd)
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          env={"PATH":os.environ["PATH"],"LC_ALL":"C"}) as ssh:
        try:
            send(ssh.stdin,frame)
            for _ in range(32):
                try:
                    reply = receive(ssh.stdout)
                except Exception:
                    print("Direct preparation: incomplete SSH frame", file=sys.stderr)
                    raise
                require(reply.get("generation") == run, "Foreign direct preparation")
                verb = reply["verb"]
                if verb == "private-source-config-error":
                    require(owner_release and set(reply) == {"generation", "verb"}, "Unexpected configuration error")
                    print("Candidate private source backup configuration is incomplete or invalid.", file=sys.stderr)
                    raise RuntimeError("Private source configuration refused")
                if verb == "placement-failure":
                    require(set(reply) == {"generation","verb","phase"} and reply["phase"] in PLACEMENT_PHASES,
                            "Unknown placement failure")
                    print("Direct placement check failed:", reply["phase"], file=sys.stderr)
                    raise RuntimeError("Placement refused")
                if verb == "sealed":
                    fields = {"generation", "verb", "digest"}
                    if owner_release:
                        fields.add("privateSourceMode")
                        require(reply.get("privateSourceMode") in ("local-only", "private-s3", "mac-direct"), "Invalid private source mode")
                    require(set(reply) == fields and re.fullmatch("[0-9a-f]{64}",reply["digest"]),
                            "Invalid direct plan")
                    ssh.stdin.close()
                    require(ssh.stdout.read(1) == b"" and ssh.wait() == 0, "Unconfirmed direct plan")
                    if owner_release:
                        print("Candidate source backup mode:", reply["privateSourceMode"], flush=True)
                    return reply["digest"]
                if verb == "ready":
                    require(set(reply) == {"generation","verb","deployment"} and
                            reply["deployment"] in (prior["id"],candidate["id"]), "Foreign web identity")
                    try:
                        result = web.immutable_ready(reply["deployment"],env["VERCEL_AUTOMATION_BYPASS_SECRET"])
                        require(result in (prior,candidate) and result["id"] == reply["deployment"], "Web identity changed")
                    except Exception:
                        print("Direct preparation: immutable READY readback failed", file=sys.stderr)
                        raise
                else:
                    require(verb == "observe" and set(reply) == {"generation","verb"}, "Unexpected prepare callback")
                    result = observed_prior(web, prior)
                try:
                    send(ssh.stdin,dict(generation=run,result=result))
                except OSError:
                    print("Direct preparation: SSH callback reply failed", file=sys.stderr)
                    raise
            raise RuntimeError("Direct callback limit exceeded")
        finally:
            ssh.stdin.close()
            ssh.stdout.close()
