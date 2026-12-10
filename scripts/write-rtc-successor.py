"""Protected single-generation writer. Window custody and the journal are enforced by the forced host command."""
import json
import rtc_direct_coordinator
import rtc_direct_tools
import rtc_live_checks
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory

from rtc_pair_recovery import AliasFenceRefused, VercelPair, require
from rtc_pair_transport import coordinate


def run(env, *, direct=False):
    approval = json.loads(env["WRITER_APPROVAL"])
    head, tree = subprocess.check_output(["git", "rev-parse", "HEAD", "HEAD^{tree}"], text=True).splitlines()
    mode = env["WRITER_MODE"]
    prepare_plan = direct and mode == "cutover" and "stage" in approval
    require(mode in ("cutover", "recover") and env["GITHUB_RUN_ATTEMPT"] == "1" and
            int(env["GITHUB_RUN_NUMBER"]) == approval["dispatchNumber"] and mode == approval["operation"] and
            env["GITHUB_SHA"] == head and (("generation" not in approval) if prepare_plan else re.fullmatch("[0-9a-f]{64}", approval["generation"])), "Dispatch refused")
    if direct:
        require(env["GITHUB_EVENT_NAME"] == "workflow_dispatch" and env["GITHUB_REF"] == "refs/heads/main" and
                env["GITHUB_REPOSITORY_ID"] == "1468252491" and env["GITHUB_ACTOR"] == "plutoless" and
                env["GITHUB_TRIGGERING_ACTOR"] == "plutoless", "Direct writer requires owner dispatch")
    prior, candidate = approval["prior"], approval["candidate"]
    def current():
        require(subprocess.check_output(["git", "ls-remote", "--exit-code", "origin", "refs/heads/main"],
                                        text=True) == head + "\trefs/heads/main\n", "Main changed")
    if mode == "cutover":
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
        if direct and mode == "cutover":
            current()
            rtc_direct_tools.deliver(head, tree, user=env["DEPLOY_SSH_USER"], host=env["DEPLOY_SSH_HOST"],
                                     port=int(env["DEPLOY_SSH_PORT"] or 22), key=key, known_hosts=pins)
            if prepare_plan:
                approval["generation"] = rtc_direct_coordinator.prepare(env, approval, head, tree, web, current, key=key, pins=pins)
        def invoke(operation):
            coordinate(operation,approval["generation"],prior,candidate,web,user=env["DEPLOY_SSH_USER"],
                       host=env["DEPLOY_SSH_HOST"],port=int(env["DEPLOY_SSH_PORT"] or 22),key=key,known_hosts=pins,
                       revision=(approval["head"], approval["tree"]) if direct else (head,tree),
                       direct_mode=mode if direct else None, writer=True, api_origin=env.get("API_ORIGIN"), acceptance=lambda checks: rtc_live_checks.accepted(
                           env["API_ORIGIN"], candidate, checks))
        if mode == "recover":
            invoke("recover")
            return
        armed = False
        try:
            for operation in ("compare","prepare","recreate","promote"):
                current()
                for target in (prior,candidate):
                    require(web.immutable_ready(target["id"],env.get("VERCEL_AUTOMATION_BYPASS_SECRET","")) == target,
                            "Immutable web target changed")
                if operation == "promote":
                    rtc_live_checks.backend(env["API_ORIGIN"],candidate)
                if operation == "prepare":
                    armed = True
                invoke(operation)
        except AliasFenceRefused:
            raise
        except Exception:
            if armed:
                invoke("recover")
            raise


if __name__ == "__main__":
    try:
        mode = os.environ["WRITER_MODE"]
        if mode in ("direct-cutover", "direct-recover"):
            approval = json.loads(os.environ["WRITER_APPROVAL"])
            require(approval["route"] == mode and (mode == "direct-recover" or "stage" in approval),
                    "Unapproved direct dispatch")
            run(dict(os.environ, WRITER_MODE=mode.removeprefix("direct-")), direct=True)
        else:
            run(os.environ)
    except Exception:
        raise SystemExit("Writer incomplete; reconcile the approved journal before retry") from None
