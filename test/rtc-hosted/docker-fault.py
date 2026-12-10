#!/usr/bin/env python3
"""Inject two interruptions only in the disposable SSH endpoint's Docker client."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

root = Path(__file__).resolve().parent.parent
docker = (root / "docker-path").read_text().strip()
args = sys.argv[1:]
interrupt = root / "interrupt-create"
if interrupt.exists() and args[-3:] == ["--no-deps", "app", "caddy"]:
    project = interrupt.read_text()
    interrupt.unlink()
    process = subprocess.Popen([docker, *args], start_new_session=True)
    deadline = time.monotonic() + 50
    while process.poll() is None and time.monotonic() < deadline:
        ids = subprocess.check_output([docker, *args[:2], "ps", "-aq", "--filter", "status=created", "--filter",
                                       "label=com.docker.compose.project=" + project, "--filter",
                                       "label=com.docker.compose.replace=app-1"]).split()
        if len(ids) == 1:
            item, = json.loads(subprocess.check_output([docker, *args[:2], "inspect", ids[0]]))
            if item["Config"]["Labels"].get("org.bili-watch-party.recovery-intent"):
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
                os.kill(os.getppid(), signal.SIGKILL)
                sys.exit(1)
        time.sleep(0.05)
    sys.exit(1)
if (root / "lose-rm").exists() and len(args) == 4 and args[2] == "rm":
    subprocess.run([docker, *args], check=True)
    (root / "lose-rm").unlink()
    os.kill(os.getppid(), signal.SIGKILL)
    sys.exit(1)
if args[2:4] == ["image", "inspect"]:
    result = subprocess.run([docker, *args], stderr=subprocess.PIPE)
    if result.returncode:
        # This endpoint sees only synthetic images. Keep the daemon error when the
        # protected caller deliberately suppresses subprocess stderr.
        (root / "image-inspect-error").write_bytes(result.stderr[:2048])
    sys.exit(result.returncode)
os.execv(docker, [docker, *args])
