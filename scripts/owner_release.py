"""Bind a routine release to this dispatch's checkout, image receipts and verified web deployments."""
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from rtc_live_checks import validate_api_origin, validate_hashes
from rtc_pair_recovery import VercelPair, digest, read, require
from rtc_publication_receipt import FILES, validated
from rtc_trial_receipt import write_private_bytes


def dispatch(env):
    require(env["GITHUB_REPOSITORY"] == "plutoless/bili-watch-party" and env["GITHUB_REPOSITORY_ID"] == "1468252491" and
            env["GITHUB_ACTOR"] == env["GITHUB_TRIGGERING_ACTOR"] == "plutoless" and
            env["GITHUB_EVENT_NAME"] == "workflow_dispatch" and env["GITHUB_RUN_ATTEMPT"] == "1" and
            env["GITHUB_REF"] == "refs/heads/main", "Owner dispatch required")
    head, tree = subprocess.check_output(["git", "rev-parse", "HEAD", "HEAD^{tree}"], text=True).splitlines()
    require(head == env["GITHUB_SHA"] == env["RELEASE_SHA"] and
            subprocess.check_output(["git", "ls-remote", "--exit-code", "origin", "refs/heads/main"], text=True)
            == head + "\trefs/heads/main\n", "Current main required")
    return head, tree


def binding(env, head, tree, prior):
    files = [(Path(env["RUNNER_TEMP"]) / name).read_bytes() for name in FILES]
    validated({"head": head}, files)
    require({"unpackedBytes", "compressedBytes"} <= json.loads(files[1]).keys(), "Measured publication required")
    target = {key: env[key] for key in ("VERCEL_PROJECT_ID", "VERCEL_ORG_ID", "WEB_ORIGIN", "API_ORIGIN")}
    return json.dumps(dict(head=head, tree=tree, prior=prior["id"], publicationRun=int(env["GITHUB_RUN_ID"]),
                           target=target, build=base64.b64encode(files[0]).decode(),
                           publication=base64.b64encode(files[1]).decode()), sort_keys=True)


def stage(env):
    head, tree = dispatch(env)
    validate_api_origin(env["API_ORIGIN"])
    web = VercelPair(env["VERCEL_PROJECT_ID"], env["VERCEL_ORG_ID"], env["WEB_ORIGIN"], env["VERCEL_TOKEN"])
    bypass = env.get("VERCEL_AUTOMATION_BYPASS_SECRET", "")
    prior = web.observe()
    raw = binding(env, head, tree, prior)
    require(web.immutable_ready(prior["id"], bypass) == prior, "Serving web revision changed")
    root = Path(env["RUNNER_TEMP"])
    hashes = root / "stage-web.sha256"
    candidate_id = subprocess.check_output(["bash", "scripts/release.sh", "--stage-web"], text=True,
                                           env=dict(env, STAGE_PREDECESSOR=prior["id"], STAGE_WEB_HASHES=str(hashes)))
    require(re.fullmatch(r"dpl_[A-Za-z0-9]+\n", candidate_id), "Invalid staged deployment")
    candidate = web.immutable_ready(candidate_id.strip(), bypass)
    require(candidate == dict(prior, id=candidate_id.strip(), release=head) and candidate["id"] != prior["id"] and
            web.observe() == prior, "Staged web identity changed")
    assets = {name: checksum for checksum, name in (line.split() for line in hashes.read_text().splitlines())}
    validate_hashes(assets)
    receipt = dict(head=head, tree=tree, prior=prior["id"], candidate=candidate["id"], publicationRun=int(env["GITHUB_RUN_ID"]),
                   apiOrigin=env["API_ORIGIN"], webHashes=assets, approvalSha256=digest(raw.encode()))
    write_private_bytes(root / "owner-stage.json", json.dumps(dict(stage=receipt, prior=prior, candidate=candidate)).encode())


def staged_release(env, head, tree):
    result = read(Path(env["RUNNER_TEMP"]) / "owner-stage.json")
    raw = binding(env, head, tree, result["prior"])
    require(digest(raw.encode()) == result["stage"]["approvalSha256"], "Staged release inputs changed")
    return dict(result, head=head, tree=tree, credential="publisher", reader="plutoless"), raw


if __name__ == "__main__":
    try:
        require(sys.argv[1:] == ["stage"], "Unknown operation")
        stage(os.environ)
    except Exception:
        raise SystemExit("Owner release stopped while staging the candidate web.") from None
