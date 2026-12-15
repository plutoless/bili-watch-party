"""Deliver the deploy-key writer's exact checked-out host modules over pinned SSH."""
import base64
import hashlib
import json
import re
import subprocess
import shlex

from rtc_pair_transport import pinned_ssh
from rtc_pair_recovery import require

MODULES = ("release_cleanup.py", "release_space.py", "rtc_direct_predecessor.py", "rtc_cache_host.py", "rtc_candidate_snapshot.py", "rtc_live_checks.py", "rtc_pair_host.py",
           "rtc_pair_recovery.py", "rtc_pair_transport.py", "rtc_publication_receipt.py", "rtc_private_sources.py",
           "rtc_seal_host.py", "rtc_successor_plan.py", "rtc_trial_receipt.py")

# This program is passed as a constant SSH command. Only a bounded data frame travels on stdin.
INSTALL = '''
import base64, hashlib, json, os, pathlib, re, shutil, stat, sys, tempfile
def check(ok):
    if not ok:
        raise ValueError("Host module verification failed")
def directory(p, *, ancestor=False, private=False):
    s = p.lstat()
    check(stat.S_ISDIR(s.st_mode) and (s.st_uid == os.geteuid() or (ancestor and s.st_uid == 0)))
    check(stat.S_IMODE(s.st_mode) == 0o700 if private else s.st_mode & 0o022 == 0)
def verify(p):
    directory(p, private=True)
    check(set(x.name for x in p.iterdir()) == set(files))
    for name, data in files.items():
        f = p / name
        s = f.lstat()
        check(stat.S_ISREG(s.st_mode) and stat.S_IMODE(s.st_mode) == 0o400 and
              s.st_uid == os.geteuid() and s.st_nlink == 1 and s.st_size == len(data) and f.read_bytes() == data)
raw = sys.stdin.buffer.read(1048577)
check(len(raw) <= 1048576 and hashlib.sha256(raw).hexdigest() == sys.argv[2])
head = sys.argv[1]
check(re.fullmatch("[0-9a-f]{40}", head))
files = {k:base64.b64decode(v, validate=True) for k,v in json.loads(raw).items()}
check(set(files) == set(sys.argv[3:]))
root = pathlib.Path.home()
directory(root)
for part in (".local", "share"):
    root = root / part
    directory(root, ancestor=True)
root = root / "bili-watch-party-deploy"
directory(root, private=True)
root = root / "direct-tools"
root.mkdir(mode=0o700, exist_ok=True)
directory(root, private=True)
target = root / head
if not os.path.lexists(target):
    temp = pathlib.Path(tempfile.mkdtemp(dir=root))
    try:
        for name,data in files.items():
            f = temp / name
            f.write_bytes(data)
            f.chmod(0o400)
        verify(temp)
        os.rename(temp, target)
    finally:
        if temp.exists():
            shutil.rmtree(temp)
verify(target)
print(sys.argv[2])
'''


def deliver(head, tree, *, user, host, port, key, known_hosts):
    require(re.fullmatch("[0-9a-f]{40}", head) and re.fullmatch("[0-9a-f]{40}", tree), "Invalid source")
    actual = subprocess.check_output(["git", "rev-parse", "HEAD", "HEAD^{tree}"], text=True).splitlines()
    require(actual == [head, tree], "Deploy tools checkout changed")
    files = {}
    for name in MODULES:
        blob = subprocess.check_output(["git", "show", head + ":scripts/" + name])
        files[name] = base64.b64encode(blob).decode("ascii")
    raw = json.dumps(files, sort_keys=True, separators=(",", ":")).encode()
    digest = hashlib.sha256(raw).hexdigest()
    require(len(raw) <= 1048576, "Deploy tools exceed transfer limit")
    command = shlex.join(["/usr/bin/python3", "-IB", "-c", INSTALL, head, digest, *MODULES])
    result = subprocess.run(pinned_ssh(user, host, port, key, known_hosts, command), input=raw,
                            capture_output=True, timeout=90)
    require(result.returncode == 0 and result.stdout == (digest + "\n").encode(), "Host module delivery unconfirmed")
