"""Protected single-generation writer. Window custody and the journal are enforced by the forced host command."""
import json
import owner_release
import rtc_direct_coordinator
import rtc_direct_tools
import rtc_live_checks
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory

from rtc_pair_recovery import VercelPair, require
from rtc_pair_transport import CommittedCleanupError, coordinate


def run(env, *, direct=False):
    claimed = env.get("GITHUB_SHA", "")
    target_sha = claimed if re.fullmatch("[0-9a-f]{40}", claimed) else "unconfirmed"
    backend = web_revision = "unconfirmed"

    def report(step):
        print(f"Release {target_sha}: {step}. Last verified revisions: backend {backend}, web {web_revision}.", flush=True)

    report("verify approval and source")
    if env["WRITER_MODE"] == "owner-main":
        head, tree = owner_release.dispatch(env)
        approval, raw = owner_release.staged_release(env, head, tree)
        env = dict(env, STAGE_APPROVAL=raw, CACHE_CREDENTIAL="publisher")
        mode, direct, prepare_plan = "owner-main", True, True
    else:
        approval = json.loads(env["WRITER_APPROVAL"])
        head, tree = subprocess.check_output(["git", "rev-parse", "HEAD", "HEAD^{tree}"], text=True).splitlines()
        mode = env["WRITER_MODE"]
        prepare_plan = direct and "stage" in approval
        require(mode == "cutover" and env["GITHUB_RUN_ATTEMPT"] == "1" and
                int(env["GITHUB_RUN_NUMBER"]) == approval["dispatchNumber"] and mode == approval["operation"] and
                env["GITHUB_SHA"] == head and (("generation" not in approval) if prepare_plan else re.fullmatch("[0-9a-f]{64}", approval["generation"])), "Dispatch refused")
        if direct:
            if env.get("DIRECT_ROUTE"):
                require(approval.get("route") == env["DIRECT_ROUTE"] and "stage" in approval, "Unapproved direct dispatch")
            require(env["GITHUB_EVENT_NAME"] == "workflow_dispatch" and env["GITHUB_REF"] == "refs/heads/main" and
                    env["GITHUB_REPOSITORY_ID"] == "1468252491" and env["GITHUB_ACTOR"] == "plutoless" and
                    env["GITHUB_TRIGGERING_ACTOR"] == "plutoless", "Direct writer requires owner dispatch")
    prior, candidate = approval["prior"], approval["candidate"]
    def current():
        require(subprocess.check_output(["git", "ls-remote", "--exit-code", "origin", "refs/heads/main"],
                                        text=True) == head + "\trefs/heads/main\n", "Main changed")
    rtc_live_checks.validate_api_origin(env["API_ORIGIN"])
    require(approval["head"] == candidate["release"] == head and approval["tree"] == tree, "Source changed")
    web = VercelPair(env["VERCEL_PROJECT_ID"], env["VERCEL_ORG_ID"], env["WEB_ORIGIN"], env["VERCEL_TOKEN"])
    require(prior["id"] != candidate["id"] and all(t["project"] == web.project and t["origin"] == web.origin
            for t in (prior,candidate)), "Web scope changed")
    with TemporaryDirectory() as tmp:
        key,pins = (Path(tmp)/k for k in ("key","pins"))
        for path,var in ((key,"DEPLOY_SSH_KEY" if direct else "RTC_SUCCESSOR_WRITER_KEY"),(pins,"DEPLOY_SSH_KNOWN_HOSTS")):
            require(env[var].strip(), "Missing writer identity")
            path.write_text(env[var]+"\n")
            path.chmod(0o600)
        if direct:
            report("deliver deployment tools")
            current()
            rtc_direct_tools.deliver(head, tree, user=env["DEPLOY_SSH_USER"], host=env["DEPLOY_SSH_HOST"],
                                     port=int(env["DEPLOY_SSH_PORT"] or 22), key=key, known_hosts=pins)
            if prepare_plan:
                report("prepare direct deployment")
                approval["generation"] = rtc_direct_coordinator.prepare(env, approval, head, tree, web, current, key=key, pins=pins)
        def invoke(operation):
            return coordinate(operation,approval["generation"],prior,candidate,web,user=env["DEPLOY_SSH_USER"],
                       host=env["DEPLOY_SSH_HOST"],port=int(env["DEPLOY_SSH_PORT"] or 22),key=key,known_hosts=pins,
                       revision=(approval["head"], approval["tree"]) if direct else (head,tree),
                       direct_mode=mode if direct else None, current=current, writer=True, api_origin=env.get("API_ORIGIN"), acceptance=lambda checks: rtc_live_checks.accepted(
                           env["API_ORIGIN"], candidate, checks))
        for operation in ("compare", "prepare", "recreate", "promote"):
            report(operation)
            current()
            for target in (prior, candidate):
                require(web.immutable_ready(target["id"], env.get("VERCEL_AUTOMATION_BYPASS_SECRET", "")) == target,
                        "Immutable web target changed")
            if operation == "promote":
                rtc_live_checks.backend(env["API_ORIGIN"], candidate)
                backend = head
                report("promote web and verify live release")
            result = invoke(operation)
            if operation == "compare":
                backend = result or "unconfirmed"
                web_revision = prior["release"]
            elif operation == "recreate":
                backend = head
        print(f"Release verified: backend {head}, web {head}", flush=True)


if __name__ == "__main__":
    try:
        env = dict(os.environ)
        # Git, SSH and public HTTPS probes inherit only the process environment.
        # The writer passes each credential explicitly to its authenticated endpoint.
        for name in ("CACHE_TOKEN", "VERCEL_TOKEN", "VERCEL_AUTOMATION_BYPASS_SECRET", "DEPLOY_SSH_KEY",
                     "RTC_SUCCESSOR_WRITER_KEY", "WRITER_APPROVAL", "STAGE_APPROVAL"):
            os.environ.pop(name, None)
        mode = env["WRITER_MODE"]
        if mode == "direct-cutover":
            run(dict(env, WRITER_MODE="cutover", DIRECT_ROUTE=mode), direct=True)
        else:
            run(env)
    except CommittedCleanupError:
        raise SystemExit("Release committed. Inspect project cleanup and record the outstanding disk measurements.") from None
    except Exception:
        raise SystemExit("Release stopped at the reported step. Current state unconfirmed; retry through the release workflow.") from None
