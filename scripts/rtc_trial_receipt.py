#!/usr/bin/env python3
"""Capture and privately verify the exact Item 116 trial approval pin."""

from datetime import datetime, timedelta, timezone
import hashlib
import io
import json
import os
from pathlib import Path
import platform
import re
import stat
import subprocess
import sys
import tarfile
from tempfile import NamedTemporaryFile
from urllib.request import urlopen
import zipfile

REPO = "plutoless/bili-watch-party"
REPO_ID = 1468252491
OWNER = "plutoless"
WORKFLOW = ".github/workflows/production-metadata.yml"
WORKFLOW_ID = 442599273
PREPARATION = {
    "run": 47981871427, "attempt": 1, "job": 147192869436,
    "head": "fc3c106deaca6ac086b005a030ba59995e6610ce",
}
RELEASE = "1ca1d5d51b844999d0be62986e5b000e7071e46c"
IMAGE = {
    "release": RELEASE,
    "imageRef": "ghcr.io/plutoless/bili-watch-party@sha256:e2ba8bc786aab8fa7bd8b7f1e06f8dce0e13665c1c2973291e25d8c50ef6f09b",
    "imageId": "sha256:06e50568454de4bb2a588b5e34bd2724f33d080b191e07ebafef5a6098f0f635",
    "manifestSha256": "5fbf4e31ac6d9e57511ba8daf7bedd327a8f9631b531bd7ba91acd2dc4322437",
}
AGE_VERSION = "v1.3.2"
AGE_ASSETS = {
    ("Darwin", "arm64"): ("darwin-arm64", "e2020b073c44f692685a24d6abc378817eb81ffaaf49fd0531ef8565f767f2f5"),
    ("Linux", "x86_64"): ("linux-amd64", "cbe24006683f8eb669266162894b9a522a1af52f2665fbc63a4bb032ed26ac10"),
}
CIPHERTEXT = "rtc-trial-receipt.age"
MAX_ARTIFACT = 8192


def require(condition):
    if not condition:
        raise ValueError("trial receipt unverified")


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def receipt_context(head, run, nonce, recipient):
    require(re.fullmatch(r"[0-9a-f]{40}", head) and 0 < run < 10**16)
    require(re.fullmatch(r"[0-9a-f]{32}", nonce) and re.fullmatch(r"age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}", recipient))
    return {
        "version": 1, "repository": REPO, "environment": "production",
        "workflow": WORKFLOW_ID, "job": "metadata", "run": run, "attempt": 1, "head": head,
        "preparation": PREPARATION, "image": IMAGE, "request": nonce,
        "recipientSha256": sha256(recipient.encode("ascii")),
    }


def capture_context():
    for name, expected in {
        "GITHUB_REPOSITORY": REPO, "GITHUB_REF": "refs/heads/main", "GITHUB_EVENT_NAME": "workflow_dispatch",
        "GITHUB_WORKFLOW_REF": f"{REPO}/{WORKFLOW}@refs/heads/main", "GITHUB_ACTOR": OWNER,
        "GITHUB_TRIGGERING_ACTOR": OWNER, "GITHUB_RUN_ATTEMPT": "1", "GITHUB_JOB": "metadata",
    }.items():
        require(os.environ.get(name) == expected)
    inputs = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes())["inputs"]
    require(inputs["capture_trial_receipt"] in ("true", True) and inputs["scope"] == "rollback")
    require(all(inputs.get(name, "") in ("false", False, "") for name in ("prepare_rollback", "prepare_trial_approval")))
    require(all(inputs.get(name, "") == "" for name in
                ("trial_release", "rollback_release", "rollback_app_image", "rollback_caddy_image")))
    recipient = inputs["receipt_recipient"]
    context = receipt_context(os.environ["GITHUB_SHA"], int(os.environ["GITHUB_RUN_ID"]),
                              inputs["receipt_nonce"], recipient)
    return recipient, context


def install_age(directory):
    platform_name, expected = AGE_ASSETS[(platform.system(), platform.machine())]
    name = f"age-{AGE_VERSION}-{platform_name}.tar.gz"
    url = f"https://github.com/FiloSottile/age/releases/download/{AGE_VERSION}/{name}"
    with urlopen(url, timeout=25) as response:
        data = response.read(25 * 1024 * 1024 + 1)
    require(len(data) <= 25 * 1024 * 1024 and sha256(data) == expected)
    directory.mkdir(mode=0o700)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for binary in ("age", "age-keygen"):
            member = archive.getmember("age/" + binary)
            require(member.isfile())
            with archive.extractfile(member) as source, (directory / binary).open("xb") as target:
                target.write(source.read())
            (directory / binary).chmod(0o700)


def age_call(directory, tool, args, data=b""):
    result = subprocess.run([str(directory / tool), *args], input=data, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, env={}, timeout=15, check=True)
    return result.stdout


def seal(digest, recipient, context):
    require(re.fullmatch(r"[0-9a-f]{64}", digest))
    root = Path(os.environ["RUNNER_TEMP"])
    payload = json.dumps(context | {"approvalSha256": digest}, separators=(",", ":")).encode()
    ciphertext = age_call(root / "rtc-receipt-tools", "age", ["-r", recipient], payload)
    require(ciphertext.startswith(b"age-encryption.org/v1\n") and len(ciphertext) < MAX_ARTIFACT)
    with (root / CIPHERTEXT).open("xb") as target:
        target.write(ciphertext)


def api(path):
    env = {key: value for key, value in os.environ.items() if key not in
           {"GH_DEBUG", "DEBUG", "GH_HOST", "GH_REPO", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"}}
    result = subprocess.run(["gh", "api", "--hostname", "github.com", f"repos/{REPO}/{path}"], env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30, check=True)
    return result.stdout


def github_json(path):
    return json.loads(api(path))


def require_main(head):
    require(github_json("git/ref/heads/main")["object"]["sha"] == head)


def verified_ciphertext(run_id, head, *, workflow=WORKFLOW, workflow_id=WORKFLOW_ID, job_name="metadata",
                        current_main=True, skipped=(), optional_skipped=(), artifact_prefix="rtc-trial-receipt", member=CIPHERTEXT,
                        steps=("Check the current main revision", "Install pinned age for receipt",
                               "Read bounded metadata over pinned SSH", "Check main before uploading receipt",
                               "Upload encrypted trial receipt")):
    if current_main:
        require_main(head)
    run = github_json(f"actions/runs/{run_id}")
    for key, expected in {
        "id": run_id, "workflow_id": workflow_id, "path": workflow, "head_sha": head,
        "head_branch": "main", "run_attempt": 1, "event": "workflow_dispatch",
        "status": "completed", "conclusion": "success",
    }.items():
        require(run[key] == expected)
    require(all(run[key]["login"] == OWNER for key in ("actor", "triggering_actor")))
    require(all(run[key]["id"] == REPO_ID and run[key]["full_name"] == REPO
                for key in ("repository", "head_repository")))

    jobs = github_json(f"actions/runs/{run_id}/attempts/1/jobs")
    skipped_names = [j["name"] for j in jobs["jobs"] if j["conclusion"] == "skipped"]
    expected = set(skipped) | (set(optional_skipped) & set(skipped_names))
    require(jobs["total_count"] == len(jobs["jobs"]) == 1 + len(expected))
    require(sorted(skipped_names) == sorted(expected))
    job, = [j for j in jobs["jobs"] if j["name"] == job_name]
    require(type(job["id"]) is int and job["id"] > 0 and job["name"] == job_name and
            job["run_id"] == run_id and job["run_attempt"] == 1 and
            job["head_sha"] == head and job["status"] == "completed" and job["conclusion"] == "success")
    for name in steps:
        require([step["conclusion"] for step in job["steps"] if step["name"] == name] == ["success"])

    artifacts = github_json(f"actions/runs/{run_id}/artifacts")
    require(artifacts["total_count"] == 1 and len(artifacts["artifacts"]) == 1)
    artifact = artifacts["artifacts"][0]
    require(artifact["name"] == f"{artifact_prefix}-{run_id}" and artifact["expired"] is False and
            0 < artifact["size_in_bytes"] <= MAX_ARTIFACT)
    created = datetime.fromisoformat(artifact["created_at"].replace("Z", "+00:00"))
    expires = datetime.fromisoformat(artifact["expires_at"].replace("Z", "+00:00"))
    require(created <= datetime.now(timezone.utc) < expires <= created + timedelta(days=1, minutes=1))
    origin = artifact["workflow_run"]
    require(origin["id"] == run_id and origin["head_sha"] == head and origin["head_branch"] == "main" and
            origin["repository_id"] == REPO_ID and origin["head_repository_id"] == REPO_ID)
    aid = artifact["id"]
    require(type(aid) is int and aid > 0)
    zipped = api(f"actions/artifacts/{aid}/zip")
    require(0 < len(zipped) <= MAX_ARTIFACT and artifact["digest"] == "sha256:" + sha256(zipped))
    with zipfile.ZipFile(io.BytesIO(zipped)) as archive:
        require(archive.namelist() == [member] and 0 < archive.getinfo(member).file_size < MAX_ARTIFACT)
        ciphertext = archive.read(member)
    require(ciphertext.startswith(b"age-encryption.org/v1\n"))
    return ciphertext


def unique_object(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs))
    return obj


def require_private_bytes(path, data):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as existing:
        info = os.fstat(existing.fileno())
        require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600 and
                info.st_uid == os.getuid() and existing.read(len(data) + 1) == data)


def require_absent(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return
    raise ValueError("trial custody path already exists")


def write_private_bytes(path, data):
    with NamedTemporaryFile(dir=path.parent, prefix=".pin-", delete=False) as output:
        temporary = Path(output.name)
        try:
            require(output.write(data) == len(data))
            output.close()
            os.link(temporary, path, follow_symlinks=False)
        except BaseException:
            try:
                temporary.unlink()
            except OSError:
                pass
            raise
        try:
            temporary.unlink()
        except OSError:
            return "stored-cleanup-pending"
    return "stored"


def store_pin(directory, data):
    saved = directory / "approval.sha256"
    try:
        require_private_bytes(saved, data)
    except FileNotFoundError:
        return write_private_bytes(saved, data)
    return "recovered"


def local_request(directory, head, run, nonce):
    require(directory.is_absolute() and directory == directory.resolve())
    require(all(not (parent / ".git").exists() for parent in (directory, *directory.parents)))
    folder = directory.stat()
    require(stat.S_ISDIR(folder.st_mode) and stat.S_IMODE(folder.st_mode) == 0o700 and folder.st_uid == os.getuid())
    identity = directory / "identity"
    key = identity.lstat()
    require(stat.S_ISREG(key.st_mode) and stat.S_IMODE(key.st_mode) == 0o600 and key.st_uid == os.getuid())
    tools = directory / "tools"
    recipient = age_call(tools, "age-keygen", ["-y", str(identity)]).decode("ascii").strip()
    return receipt_context(head, run, nonce, recipient)


def request_bytes(context):
    return (json.dumps(context, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def bind_request(directory, head, run, nonce):
    context = local_request(directory, head, run, nonce)
    request = directory / "request.json"
    require_absent(directory / "approval.sha256")
    require_absent(request)
    return write_private_bytes(request, request_bytes(context))


def verify(directory, head, run, nonce):
    expected = local_request(directory, head, run, nonce)
    request = directory / "request.json"
    bound = request_bytes(expected)
    require_private_bytes(request, bound)
    encrypted = verified_ciphertext(run, head)
    plaintext = age_call(directory / "tools", "age", ["-d", "-i", str(directory / "identity")], encrypted)
    require(len(plaintext) <= 2048)
    payload = json.loads(plaintext, object_pairs_hook=unique_object)
    digest = payload.pop("approvalSha256")
    require(payload == expected and re.fullmatch(r"[0-9a-f]{64}", digest))
    require_main(head)
    require_private_bytes(request, bound)
    return store_pin(directory, (digest + "\n").encode("ascii"))


def main(args):
    os.umask(0o077)
    if args == ["runner-setup"]:
        capture_context()
        install_age(Path(os.environ["RUNNER_TEMP"]) / "rtc-receipt-tools")
    elif len(args) == 2 and args[0] == "install":
        install_age(Path(args[1]))
    elif len(args) == 5 and args[0] == "bind-request":
        status = bind_request(Path(args[1]), args[2], int(args[3]), args[4])
        message = "Trial receipt request bound in private custody."
        if status == "stored-cleanup-pending":
            message += " Private scratch cleanup pending."
        print(message)
    elif len(args) == 5 and args[0] == "verify":
        status = verify(Path(args[1]), args[2], int(args[3]), args[4])
        print({
            "stored": "Trial receipt verified in private custody.",
            "stored-cleanup-pending": "Trial receipt verified in private custody. Private scratch cleanup pending.",
            "recovered": "Existing trial receipt verified in private custody.",
        }[status])
    else:
        raise ValueError


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except KeyboardInterrupt:
        if sys.argv[1:2] == ["verify"]:
            sys.exit("metadata:trial-receipt-interrupted. Rerun the same still-live local verification request.")
        if sys.argv[1:2] == ["bind-request"]:
            sys.exit("metadata:trial-request-interrupted. Verify only the same still-live locally expected request.")
        sys.exit("metadata:trial-receipt-unverified")
    except (KeyError, TypeError, ValueError, AttributeError, OSError, subprocess.SubprocessError,
            tarfile.TarError, zipfile.BadZipFile, RuntimeError):
        sys.exit("metadata:trial-receipt-unverified")
