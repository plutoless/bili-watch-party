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


def backend_inputs():
    selectors = [os.environ.get(key, "") for key in ("ROLLBACK_RELEASE", "ROLLBACK_APP_IMAGE", "ROLLBACK_CADDY_IMAGE")]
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


def prepare_backend(ssh, deployment, recheck_alias):
    selectors, env, script = backend_inputs()
    # The script is static and the selectors were checked above. The only
    # Vercel value sent to the host is the rechecked deployment ID, via stdin.
    remote = shlex.join([
        "timeout", "-k", "5s", "65s", "env", "-u", "BASH_ENV", "bash", "--noprofile", "--norc",
        "-c", script.decode("utf-8"), "rollback-prepare", *selectors, "prepare",
    ])
    with subprocess.Popen(
        ["timeout", "-k", "5s", "90s", *ssh, remote], env=env,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    ) as session:
        require(session.stdout.readline(129) == b"rollback-backend-v1\n", "backend-rollback-unverified")
        recheck_alias()
        session.stdin.write((deployment + "\n").encode("ascii"))
        session.stdin.close()
        receipt = session.stdout.read(129)
        require(receipt == b"rollback-draft-v1\n" and session.wait(timeout=5) == 0, "rollback-draft-unverified")


def readback(ssh):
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
    web = get_vercel(f"/v13/deployments/{deployment}{query}", token)
    require(web.get("id") == deployment and web.get("projectId") == project and
            web.get("target") == "production" and web.get("readyState") == "READY", "web-fallback-unverified")
    def recheck_alias():
        after = get_vercel(alias_path, token)
        require(after.get("projectId") == project and after.get("deploymentId") == deployment, "web-fallback-changed")

    prepare = os.environ.get("PREPARE_ROLLBACK") == "true"
    if prepare:
        prepare_backend(ssh, deployment, recheck_alias)
    else:
        check_backend(ssh)
        recheck_alias()
    signer = {"true": "both-present", "false": "incomplete"}.get(os.environ.get("SIGNER_CONFIGURED"), "unknown")
    receipt = {"rollback_backend": "matched-retained", "effective_media": "matched-rtc-off",
               "web_fallback": "active-ready", "signer_configured": signer,
               "signer_format": "not-assessed", "signer_provisioning": "not-assessed"}
    if prepare:
        receipt["rollback_draft"] = "private-unapproved"
    return receipt


if __name__ == "__main__":
    try:
        print(json.dumps(readback(sys.argv[1:]), separators=(",", ":")))
    except Unverified as failure:
        sys.exit("metadata:" + str(failure))
    except (OSError, ValueError, TypeError, AttributeError, subprocess.TimeoutExpired, http.client.HTTPException):
        sys.exit("metadata:rollback-unverified")
