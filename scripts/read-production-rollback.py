#!/usr/bin/env python3
"""Project read-only rollback checks to a status, keeping selectors private."""

import http.client
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys


class Unverified(Exception):
    pass


def require(condition, status):
    if not condition:
        raise Unverified(status)


def get_vercel(path, token):
    connection = http.client.HTTPSConnection("api.vercel.com", timeout=10)
    try:
        connection.request("GET", path, headers={"Authorization": "Bearer " + token, "Accept": "application/json"})
        response = connection.getresponse()
        require(response.status == 200, "web-fallback-unverified")
        body = response.read(65537)
        require(len(body) <= 65536, "web-fallback-unverified")
        return json.loads(body)
    finally:
        connection.close()


def backend_inputs(trial_release=None):
    if trial_release is None:
        selectors = [os.environ.get(key, "") for key in ("ROLLBACK_RELEASE", "ROLLBACK_APP_IMAGE", "ROLLBACK_CADDY_IMAGE")]
    else:
        # Bind preparation to the retained target of the successful protected draft run.
        selectors = [
            "2aaa2d844a6ea3dd9ef0b74e088acf85c7c2dedc",
            "sha256:2fcc3accde8f94dc831360711211bee2f9e711adc352a99dbd5f1c25e4cbe51c",
            "sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0",
        ]
    require(re.fullmatch(r"[0-9a-f]{40}", selectors[0]) and
            all(re.fullmatch(r"sha256:[0-9a-f]{64}", value) for value in selectors[1:]),
            "rollback-selectors")
    env = {key: os.environ[key] for key in ("HOME", "PATH", "SSH_AUTH_SOCK") if key in os.environ}
    env["LC_ALL"] = "C"
    return selectors, env, Path(__file__).with_name("production-rollback-remote.sh").read_bytes()


def check_backend(ssh):
    selectors, env, script = backend_inputs()
    remote = "timeout -k 5s 65s env -u BASH_ENV bash --noprofile --norc -s -- " + " ".join(selectors)
    result = subprocess.run(
        ["/bin/bash", "-c", 'set -o pipefail; "$@" | head -c 129', "rollback-read",
         "timeout", "-k", "5s", "90s", *ssh, remote],
        env=env, input=script,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=95,
    )
    require(result.returncode == 0 and result.stdout == b"rollback-backend-v1\n", "backend-rollback-unverified")


def check_trial_main(env):
    checkout = os.environ.get("GITHUB_SHA", "")
    require(re.fullmatch(r"[0-9a-f]{40}", checkout), "trial-main-unverified")
    result = subprocess.run(
        ["git", "ls-remote", "--exit-code", "origin", "refs/heads/main"], env=env,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10,
    )
    require(result.returncode == 0 and result.stdout == f"{checkout}\trefs/heads/main\n".encode(),
            "trial-main-unverified")


def prepare_backend(ssh, deployment, recheck_alias, trial_release=None, capture=False):
    selectors, env, script = backend_inputs(trial_release)
    operation = ["prepare"] if trial_release is None else ["trial-approval", trial_release]
    expected = b"rollback-draft-v1\n" if trial_release is None else b"rtc-trial-approval-v1\n"
    if capture:
        operation[0] = "trial-receipt"
    # The script is static and the selectors were checked above. The only
    # Vercel value sent to the host is the rechecked deployment ID, via stdin.
    remote = shlex.join([
        "timeout", "-k", "5s", "65s", "env", "-u", "BASH_ENV", "bash", "--noprofile", "--norc",
        "-c", script.decode("utf-8"), "rollback-prepare", *selectors, *operation,
    ])
    with subprocess.Popen(
        ["timeout", "-k", "5s", "90s", *ssh, remote], env=env,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    ) as session:
        require(session.stdout.readline(129) == b"rollback-backend-v1\n", "backend-rollback-unverified")
        if trial_release is not None:
            check_trial_main(env)
        recheck_alias()
        if trial_release is not None:
            check_trial_main(env)
        session.stdin.write((deployment + "\n").encode("ascii"))
        session.stdin.close()
        receipt = session.stdout.read(129)
        if capture:
            match = re.fullmatch(rb"rtc-trial-receipt-v1:([0-9a-f]{64})\n", receipt)
            require(session.wait(timeout=5) == 0 and match, "trial-receipt-unverified")
        else:
            require(receipt == expected and session.wait(timeout=5) == 0,
                    "rollback-draft-unverified" if trial_release is None else "trial-approval-unverified")
    if trial_release is not None:
        check_trial_main(env)
    if capture:
        return match[1].decode("ascii")


def readback(ssh):
    prepare = os.environ.get("PREPARE_ROLLBACK") == "true"
    trial = os.environ.get("PREPARE_TRIAL_APPROVAL") == "true"
    capture = os.environ.get("CAPTURE_TRIAL_RECEIPT") == "true"
    trial_release = os.environ.get("TRIAL_APPROVAL_RELEASE", "") if trial else None
    if capture:
        from rtc_trial_receipt import RELEASE, capture_context, seal

        require(not prepare and not trial, "trial-receipt-unverified")
        recipient, context = capture_context()
        trial_release = RELEASE
    if trial:
        require(not prepare and re.fullmatch(r"[0-9a-f]{40}", trial_release), "trial-release-unverified")
    domain = os.environ.get("WEB_ORIGIN", "")
    project = os.environ.get("VERCEL_PROJECT_ID", "")
    org = os.environ.get("VERCEL_ORG_ID", "")
    token = os.environ.get("VERCEL_TOKEN", "")
    require(re.fullmatch(r"https://[a-z0-9.-]+", domain) and re.fullmatch(r"prj_[A-Za-z0-9]+", project) and
            re.fullmatch(r"[A-Za-z0-9_]+", org) and re.fullmatch(r"[!-~]+", token), "vercel-config")
    query = f"?teamId={org}" if org.startswith("team_") else ""
    alias_path = f"/v4/aliases/{domain.removeprefix('https://')}{query}"
    alias = get_vercel(alias_path, token)
    deployment = alias.get("deploymentId", "")
    require(alias.get("projectId") == project and isinstance(deployment, str) and
            re.fullmatch(r"dpl_[A-Za-z0-9]+", deployment), "web-fallback-unverified")
    def check_ready():
        web = get_vercel(f"/v13/deployments/{deployment}{query}", token)
        require(web.get("id") == deployment and web.get("projectId") == project and
                web.get("target") == "production" and web.get("readyState") == "READY", "web-fallback-unverified")

    check_ready()

    def recheck_alias():
        after = get_vercel(alias_path, token)
        require(after.get("projectId") == project and after.get("deploymentId") == deployment, "web-fallback-changed")

    if capture:
        digest = prepare_backend(ssh, deployment, recheck_alias, trial_release, capture=True)
        check_ready()
        recheck_alias()
        seal(digest, recipient, context)
    elif prepare or trial:
        prepare_backend(ssh, deployment, recheck_alias, trial_release)
    else:
        check_backend(ssh)
        recheck_alias()
    signer = {"true": "both-present", "false": "incomplete"}.get(os.environ.get("SIGNER_CONFIGURED"), "unknown")
    receipt = {"rollback_backend": "matched-retained", "effective_media": "matched-rtc-off",
               "web_fallback": "active-ready", "signer_configured": signer,
               "signer_format": "not-assessed", "signer_provisioning": "not-assessed"}
    if prepare:
        receipt["rollback_draft"] = "private-unapproved"
    if trial:
        receipt["trial_approval_record"] = "verified-in-release-account"
    if capture:
        receipt["trial_receipt"] = "encrypted"
    return receipt


if __name__ == "__main__":
    try:
        print(json.dumps(readback(sys.argv[1:]), separators=(",", ":")))
    except Unverified as failure:
        sys.exit("metadata:" + str(failure))
    except (OSError, KeyError, ValueError, TypeError, AttributeError, subprocess.SubprocessError, http.client.HTTPException):
        sys.exit("metadata:rollback-unverified")
