"""Protected cache-only dispatch and authenticated retrieval of the exact encrypted receipt."""
import json
import os
from pathlib import Path
import re
import time
import sys
import subprocess
from tempfile import TemporaryDirectory

import rtc_cache_coordinator as cache
import rtc_trial_receipt as trust


def dispatch():
    env = os.environ
    approval = json.loads(env.pop("CACHE_APPROVAL"), object_pairs_hook=trust.unique_object)
    require = trust.require
    require(env["GITHUB_SHA"] == approval["head"] == env["REVIEWED_SUCCESSOR"] and
            env["GITHUB_RUN_ATTEMPT"] == "1" and int(env["GITHUB_RUN_NUMBER"]) == approval["dispatchNumber"] and
            re.fullmatch("[0-9a-f]{64}", approval["generation"]) and env["CACHE_CREDENTIAL"] == approval.get("credential", "reader") and
            ((env["CACHE_CREDENTIAL"] == "reader" and env["GHCR_PULL_USERNAME"] == approval["reader"]) or
             (env["CACHE_CREDENTIAL"] == "publisher" and approval["reader"] == trust.OWNER))
            and env["CACHE_TOKEN"] and env["RTC_SUCCESSOR_CACHE_KEY"])
    require(subprocess.check_output(["git", "rev-parse", "HEAD^{tree}"], text=True).strip() == approval["tree"])
    recipient = approval["recipient"]
    require(re.fullmatch("age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}", recipient))
    root = Path(env["RUNNER_TEMP"])
    tools = root / "cache-receipt-tools"
    trust.install_age(tools)
    trust.age_call(tools, "age", ["-r", recipient], b"placement custody preflight")
    with TemporaryDirectory(dir=root) as directory:
        env.update(CACHE_PRIOR_WEB=json.dumps(approval["prior"]), CACHE_GENERATION=approval["generation"],
                   CACHE_RECEIPT_DIRECTORY=str(Path(directory).resolve()))
        web = cache.VercelPair(env["VERCEL_PROJECT_ID"], env["VERCEL_ORG_ID"], env["WEB_ORIGIN"], env["VERCEL_TOKEN"])
        candidate = approval["candidate"]
        prior = approval["prior"]
        require(candidate == dict(prior, id=candidate["id"], release=approval["head"]) and candidate["id"] != prior["id"])
        require(env.get("VERCEL_AUTOMATION_BYPASS_SECRET"))
        observed = int(time.time())
        ready = []
        for target in (candidate, prior):
            entry = web.immutable_ready(target["id"], env["VERCEL_AUTOMATION_BYPASS_SECRET"], with_url=True)
            require(entry["descriptor"] == target)
            ready.append(entry)
        require(web.observe() == prior)
        cache.main()
        data = (Path(directory) / ("cache-placement-" + approval["generation"] + ".json")).read_bytes()
        parsed = json.loads(data)
        require(parsed == dict(generation=approval["generation"], release=approval["head"], tree=approval["tree"],
                               web=approval["prior"]))
        require(web.observe() == prior)
        data = json.dumps(dict(parsed, ready=ready, observed=observed, team=web.team,
                               cacheRun=int(env["GITHUB_RUN_ID"])), sort_keys=True).encode()
        encrypted = trust.age_call(tools, "age", ["-r", recipient], data)
        require(encrypted.startswith(b"age-encryption.org/v1\n"))
        trust.write_private_bytes(root / "rtc-cache-placement.age", encrypted)


def retrieve(directory, head, tree, generation, run):
    from rtc_pair_recovery import private
    trust.require(directory.is_absolute() and directory == directory.resolve() and
                  not any((p / ".git").exists() for p in (directory, *directory.parents)))
    private(directory, 0o700)
    private(directory / "identity", 0o600)
    ciphertext = trust.verified_ciphertext(run, head, workflow=".github/workflows/release.yml", workflow_id=427756214,
        job_name="cache_successor", current_main=False, skipped=("verify","deploy","pull_preflight","compare_successor","stage_successor_web","successor_writer"),
        optional_skipped=("historical_activation",), artifact_prefix="rtc-cache-placement", member="rtc-cache-placement.age",
        steps=("Place approved image and encrypt exact receipt","Retain encrypted placement receipt"))
    data = trust.age_call(directory / "tools", "age", ["-d","-i",str(directory/"identity")], ciphertext)
    parsed = json.loads(data, object_pairs_hook=trust.unique_object)
    trust.require(re.fullmatch("[0-9a-f]{64}", generation) and re.fullmatch("[0-9a-f]{40}", tree) and
                  parsed["cacheRun"] == run and parsed["generation"] == generation and parsed["release"] == head and parsed["tree"] == tree)
    target = directory / ("cache-placement-" + generation + ".json")
    try:
        trust.write_private_bytes(target, data)
    except FileExistsError:
        trust.require_private_bytes(target,data)


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["dispatch"]:
            dispatch()
        else:
            mode,directory,head,tree,generation,run = sys.argv[1:]
            trust.require(mode == "retrieve")
            retrieve(Path(directory), head, tree, generation, int(run))
    except Exception:
        raise SystemExit("Placement custody incomplete; reconcile the exact run before retry") from None
