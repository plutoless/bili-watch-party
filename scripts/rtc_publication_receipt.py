"""Seal and verify the two original files for an independently approved publication request."""
import base64
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory

import rtc_trial_receipt as trust

WORKFLOW = ".github/workflows/publish-rtc-image.yml"
PACKAGE = "17650960"
MEMBER = "rtc-publication.age"
FILES = ("rtc-image-receipt.json", "rtc-publication.json")
STEPS = ("Validate publication receipt custody", "Check the exact main SHA and private package boundary",
         "Build and qualify the exact App image", "Publish the qualified image without a repository link",
         "Encrypt original publication receipts", "Upload encrypted publication receipts")


def request(head, tree, nonce, recipient, run_number):
    trust.require(type(run_number) is int and run_number > 0)
    for value, pattern in ((head, "[0-9a-f]{40}"), (tree, "[0-9a-f]{40}"), (nonce, "[0-9a-f]{32}"),
                           (recipient, "age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}")):
        trust.require(isinstance(value, str) and re.fullmatch(pattern, value))
    return dict(version=1, repository=trust.REPO, workflow=WORKFLOW, head=head, tree=tree, request=nonce,
                recipientSha256=trust.sha256(recipient.encode()), packageId=PACKAGE, runNumber=run_number)


def commitment(binding):
    return trust.sha256(json.dumps(binding, sort_keys=True, separators=(",", ":")).encode())


def validated(binding, files):
    trust.require(len(files) == 2 and all(0 < len(data) <= 2048 for data in files))
    build, pub = [json.loads(data, object_pairs_hook=trust.unique_object) for data in files]
    sizes = {"unpackedBytes", "compressedBytes"}
    if sizes.intersection(pub):
        trust.require(all(type(pub.get(key)) is int and 0 < pub[key] < 10**11 for key in sizes))
    trust.require(set(pub) - sizes == {"sourceSha", "imageId", "manifestSha256", "imageRef", "packageId"} and
                  pub["sourceSha"] == binding["head"] and pub["packageId"] == PACKAGE and
                  re.fullmatch("sha256:[0-9a-f]{64}", pub["imageId"]) and
                  re.fullmatch("[0-9a-f]{64}", pub["manifestSha256"]) and
                  re.fullmatch(r"ghcr\.io/plutoless/bili-watch-party@sha256:[0-9a-f]{64}", pub["imageRef"]))
    expected = {k: pub[k] for k in ("sourceSha", "imageId", "manifestSha256")}
    trust.require(build == dict(expected, platform="linux/amd64", uid=1000, positive="accepted",
                                wrongDigest="refused", playbackReceipts=True) and build["playbackReceipts"] is True)


def checked_request():
    env = os.environ
    for k, v in {"GITHUB_REPOSITORY": trust.REPO, "GITHUB_EVENT_NAME": "workflow_dispatch",
                 "GITHUB_REF": "refs/heads/main", "GITHUB_JOB": "publish", "GITHUB_RUN_ATTEMPT": "1",
                 "GITHUB_WORKFLOW_REF": f"{trust.REPO}/{WORKFLOW}@refs/heads/main",
                 "GITHUB_ACTOR": trust.OWNER, "GITHUB_TRIGGERING_ACTOR": trust.OWNER}.items():
        trust.require(env[k] == v)
    inputs = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_bytes())["inputs"]
    head, tree = subprocess.check_output(["git", "rev-parse", "HEAD", "HEAD^{tree}"], text=True).splitlines()
    trust.require(head == env["GITHUB_SHA"] == inputs["release"] and inputs["operation"] == "publish"
                  and inputs["package"] == PACKAGE)
    recipient = inputs["receipt_recipient"]
    binding = request(head, tree, inputs["receipt_request"], recipient, int(env["GITHUB_RUN_NUMBER"]))
    trust.require(commitment(binding) == env["APPROVED_REQUEST"])
    return binding, recipient


def envelope(binding, run, files):
    validated(binding, files)
    return json.dumps(dict(binding=binding, run=run, attempt=1,
                           files=[base64.b64encode(data).decode() for data in files])).encode()


def unpack(payload, binding, run):
    data = json.loads(payload, object_pairs_hook=trust.unique_object)
    trust.require(data["binding"] == binding and data["run"] == run and data["attempt"] == 1)
    files = [base64.b64decode(value, validate=True) for value in data["files"]]
    validated(binding, files)
    return files


def publication_ciphertext(run, head):
    return trust.verified_ciphertext(run, head, workflow=WORKFLOW, workflow_id=442743031,
                                     job_name="publish", skipped=("qualify",), artifact_prefix="rtc-publication",
                                     member=MEMBER, steps=STEPS, current_main=False)


def save_pair(directory, run, files):
    target = directory / f"publication-{run}"
    lock = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if os.path.lexists(target):
            info = target.lstat()
            trust.require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700
                          and info.st_uid == os.getuid() and set(os.listdir(target)) == set(FILES))
            for name, data in zip(FILES, files):
                trust.require_private_bytes(target / name, data)
            return
        with TemporaryDirectory(dir=directory) as temp:
            pair = Path(temp) / "pair"
            pair.mkdir(mode=0o700)
            for name, data in zip(FILES, files):
                trust.write_private_bytes(pair / name, data)
            pair.rename(target)
    finally:
        os.close(lock)


def main():
    mode, *args = sys.argv[1:]
    if mode in ("preflight", "seal"):
        binding, recipient = checked_request()
        root = Path(os.environ["RUNNER_TEMP"])
        tools = root / "rtc-receipt-tools"
        if mode == "preflight":
            trust.install_age(tools)
            trust.age_call(tools, "age", ["-r", recipient], b"publication recipient check")
            return
        files = [(root / name).read_bytes() for name in FILES]
        payload = envelope(binding, int(os.environ["GITHUB_RUN_ID"]), files)
        ciphertext = trust.age_call(tools, "age", ["-r", recipient], payload)
        trust.require(ciphertext.startswith(b"age-encryption.org/v1\n") and len(ciphertext) < trust.MAX_ARTIFACT)
        trust.write_private_bytes(root / MEMBER, ciphertext)
        return
    trust.require(mode in ("bind", "verify"))
    location, head, tree, nonce, number, *runs = args
    directory = Path(location)
    trust.require(directory.is_absolute() and directory == directory.resolve() and
                  not any((parent / ".git").exists() for parent in (directory, *directory.parents)))
    for path, permissions in ((directory, 0o700), (directory / "identity", 0o600)):
        info = path.lstat()
        trust.require(info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == permissions and
                      (stat.S_ISDIR(info.st_mode) if path == directory else stat.S_ISREG(info.st_mode)))
    tools = directory / "tools"
    recipient = trust.age_call(tools, "age-keygen", ["-y", str(directory / "identity")]).decode().strip()
    binding = request(head, tree, nonce, recipient, int(number))
    if mode == "bind":
        trust.require(not runs)
        print(commitment(binding))
        return
    run, = map(int, runs)
    ciphertext = publication_ciphertext(run, head)
    files = unpack(trust.age_call(tools, "age", ["-d", "-i", str(directory / "identity")], ciphertext), binding, run)
    save_pair(directory, run, files)



if __name__ == "__main__":
    try:
        main()
    except Exception:
        raise SystemExit("Publication receipt refused") from None
