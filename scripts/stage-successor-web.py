"""Stage one owner-bound web target and return its deployment ID only in encrypted custody."""
import base64
import json
import os
from pathlib import Path
import re
import subprocess

import rtc_publication_receipt as publication

trust = publication.trust
TARGET = ("API_ORIGIN", "MEDIA_ORIGIN", "WEB_ORIGIN", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID")


def main():
    raw = os.environ.pop("STAGE_APPROVAL")
    approved = json.loads(raw, object_pairs_hook=trust.unique_object)
    head, tree = subprocess.check_output(["git", "rev-parse", "HEAD", "HEAD^{tree}"], text=True).splitlines()
    env = os.environ
    trust.require(head == env["RELEASE_SHA"] == env["GITHUB_SHA"] == approved["head"] and
                  tree == approved["tree"] and env["GITHUB_RUN_ATTEMPT"] == "1" and
                  approved["dispatchNumber"] == int(env["GITHUB_RUN_NUMBER"]) and env["VERCEL_TOKEN"])
    files = [base64.b64decode(approved[k], validate=True) for k in ("build", "publication")]
    publication.validated({"head": head}, files)
    trust.require(type(approved["publicationRun"]) is int and approved["publicationRun"] > 0 and
                  re.fullmatch("dpl_[A-Za-z0-9]+", approved["prior"]) and
                  set(approved["target"]) == set(TARGET) and
                  all(isinstance(v, str) for v in approved["target"].values()))
    recipient = approved["recipient"]
    trust.require(re.fullmatch("age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}", recipient))
    root = Path(env["RUNNER_TEMP"])
    tools = root / "rtc-stage-tools"
    trust.install_age(tools)
    trust.age_call(tools, "age", ["-r", recipient], b"staging receipt check")
    result = subprocess.check_output(["bash", "scripts/release.sh", "--stage-web"], text=True,
                                     env=dict(env, **approved["target"], STAGE_PREDECESSOR=approved["prior"],
                                              STAGE_WEB_HASHES=str(root / "stage-web.sha256")),
                                     stderr=subprocess.DEVNULL)
    trust.require(re.fullmatch(r"dpl_[A-Za-z0-9]+\n", result))
    receipt = dict(approvalSha256=trust.sha256(raw.encode()), head=head, tree=tree, prior=approved["prior"],
                   candidate=result.strip(), run=int(env["GITHUB_RUN_ID"]), publicationRun=approved["publicationRun"])
    receipt["webHashes"] = {path: digest for digest, path in
                            (line.split() for line in (root / "stage-web.sha256").read_text().splitlines())}
    receipt["apiOrigin"] = approved["target"]["API_ORIGIN"]
    ciphertext = trust.age_call(tools, "age", ["-r", recipient], json.dumps(receipt).encode())
    trust.require(ciphertext.startswith(b"age-encryption.org/v1\n"))
    trust.write_private_bytes(root / "rtc-web-stage.age", ciphertext)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        raise SystemExit("Web staging incomplete; reconcile the provider before another dispatch") from None
