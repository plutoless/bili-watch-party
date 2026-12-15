"""Offline publication custody regression. Pass the directory containing the verified age binaries."""
from datetime import datetime, timedelta, timezone
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import rtc_publication_receipt as receipt

tools = Path(sys.argv[1]).resolve()
with tempfile.TemporaryDirectory() as scratch:
    root = Path(scratch)
    for name in ("identity", "foreign"):
        subprocess.run([tools / "age-keygen", "-o", root / name], stderr=subprocess.DEVNULL, check=True)
    recipient = receipt.trust.age_call(tools, "age-keygen", ["-y", str(root / "identity")]).decode().strip()
    head, tree = subprocess.check_output(["git", "rev-parse", "HEAD", "HEAD^{tree}"], text=True).splitlines()
    nonce = "2" * 32
    binding = receipt.request(head, tree, nonce, recipient, 42)
    inputs = dict(operation="publish", release=head, package=receipt.PACKAGE, receipt_recipient=recipient,
                  receipt_request=nonce)
    env = dict(GITHUB_REPOSITORY=receipt.trust.REPO, GITHUB_EVENT_NAME="workflow_dispatch",
               GITHUB_REF="refs/heads/main", GITHUB_JOB="publish", GITHUB_RUN_ATTEMPT="1",
               GITHUB_WORKFLOW_REF=f"{receipt.trust.REPO}/{receipt.WORKFLOW}@refs/heads/main",
               GITHUB_ACTOR=receipt.trust.OWNER, GITHUB_TRIGGERING_ACTOR=receipt.trust.OWNER,
               GITHUB_SHA=head, GITHUB_RUN_NUMBER="42", APPROVED_REQUEST=receipt.commitment(binding),
               GITHUB_EVENT_PATH=str(root / "event"))
    def refused(call):
        try:
            call()
        except (ValueError, KeyError, subprocess.CalledProcessError):
            return
        raise AssertionError("Expected refusal")
    with patch.dict(os.environ, env, clear=True):
        for changes in ({}, {"receipt_recipient": ""}, {"receipt_recipient": "age1" + "q" * 58},
                        {"receipt_request": None}, {"receipt_request": "4" * 32}):
            (root / "event").write_text(json.dumps({"inputs": inputs | changes}))
            if not changes:
                assert receipt.checked_request() == (binding, recipient)
            else:
                refused(receipt.checked_request)
        (root / "event").write_text(json.dumps({"inputs": inputs}))
        os.environ["GITHUB_RUN_NUMBER"] = "43"
        refused(receipt.checked_request)
    identity = dict(sourceSha=head, imageId="sha256:" + "3" * 64, manifestSha256="4" * 64)
    build = dict(identity, platform="linux/amd64", uid=1000, positive="accepted", wrongDigest="refused", playbackReceipts=True)
    pub = dict(identity, imageRef="ghcr.io/plutoless/bili-watch-party@sha256:" + "5"*64, packageId=receipt.PACKAGE)
    files = [json.dumps(build, indent=3).encode() + b"\n", json.dumps(pub).encode() + b"\n"]
    payload = receipt.envelope(binding, 123, files)
    cipher = receipt.trust.age_call(tools, "age", ["-r", recipient], payload)
    decrypt = lambda key: receipt.trust.age_call(tools, "age", ["-d", "-i", str(root / key)], cipher)
    assert receipt.unpack(decrypt("identity"), binding, 123) == files
    refused(lambda: decrypt("foreign"))
    refused(lambda: receipt.unpack(payload, binding, 124))
    refused(lambda: receipt.envelope(binding, 123, [files[0], json.dumps(pub | {"packageId":"1"}).encode()]))
    receipt.save_pair(root, 123, files)
    receipt.save_pair(root, 123, files)
    dest = root / "publication-123"
    conflict = dest / receipt.FILES[1]
    conflict.write_bytes(b"conflicting prior receipt")
    refused(lambda: receipt.save_pair(root, 123, files))
    assert conflict.read_bytes() == b"conflicting prior receipt" and (dest / receipt.FILES[0]).read_bytes() == files[0]
    (dest / receipt.FILES[0]).unlink()
    refused(lambda: receipt.save_pair(root, 123, files))
    assert not (dest / receipt.FILES[0]).exists() and conflict.read_bytes() == b"conflicting prior receipt"
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr(receipt.MEMBER, cipher)
    now = datetime.now(timezone.utc)
    repo = dict(full_name=receipt.trust.REPO, id=receipt.trust.REPO_ID)
    owner = dict(login=receipt.trust.OWNER)
    run_meta = dict(id=123, workflow_id=442743031, path=receipt.WORKFLOW, head_sha=head, head_branch="main",
                    run_attempt=1, event="workflow_dispatch", status="completed", conclusion="success",
                    actor=owner, triggering_actor=owner, repository=repo, head_repository=repo)
    job = dict(id=5, name="publish", run_id=123, run_attempt=1, head_sha=head, status="completed",
               conclusion="success", steps=[dict(name=s, conclusion="success") for s in receipt.STEPS])
    artifact = dict(id=6, name="rtc-publication-123", expired=False, size_in_bytes=len(archive.getvalue()),
                    created_at=now.isoformat(), expires_at=(now+timedelta(days=1)).isoformat(),
                    digest="sha256:" + receipt.trust.sha256(archive.getvalue()),
                    workflow_run=dict(id=123, head_sha=head, head_branch="main", repository_id=repo["id"],
                                      head_repository_id=repo["id"]))
    responses = {"git/ref/heads/main": {"object": {"sha": "0"*40}}, "actions/runs/123": run_meta,
                 "actions/runs/123/attempts/1/jobs": dict(total_count=2, jobs=[job, dict(name="qualify", conclusion="skipped")]),
                 "actions/runs/123/artifacts": dict(total_count=1, artifacts=[artifact])}
    with patch.object(receipt.trust, "github_json", responses.__getitem__), patch.object(
            receipt.trust, "api", {"actions/artifacts/6/zip": archive.getvalue()}.__getitem__):
        assert receipt.publication_ciphertext(123, head) == cipher
        refused(lambda: receipt.trust.verified_ciphertext(123, head))
        # Receipt verification permits only the named additional skipped job for the newer layout.
        def optional():
            return receipt.trust.verified_ciphertext(123, head, workflow=receipt.WORKFLOW, workflow_id=442743031,
                job_name="publish", skipped=("qualify",), optional_skipped=("historical_activation",),
                artifact_prefix="rtc-publication", member=receipt.MEMBER, steps=receipt.STEPS, current_main=False)
        assert optional() == cipher
        jobs = responses["actions/runs/123/attempts/1/jobs"]
        jobs["total_count"] += 1
        extra = dict(name="historical_activation", conclusion="skipped")
        jobs["jobs"].append(extra)
        assert optional() == cipher
        extra["conclusion"] = "success"
        refused(optional)
        jobs["jobs"].pop()
        jobs["total_count"] -= 1
        run_meta["id"] = 999
        refused(lambda: receipt.publication_ciphertext(123, head))
print("Synthetic age round trip retained exact JSON bytes and rejected unbound identities and requests.")
