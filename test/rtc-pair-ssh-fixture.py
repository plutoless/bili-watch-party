#!/usr/bin/env python3
"""Execute the host endpoint locally with a distinct environment and private home."""
import json
import os
import subprocess
from pathlib import Path
import sys

root = Path(sys.argv[0]).absolute().parent
args = sys.argv[1:]
expected = ['-T', '-F', '/dev/null', '-p', '2222', '-i', str(root / 'key'), '-o', 'BatchMode=yes',
            '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=' + str(root / 'pins'),
            '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes',
            '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
            'fixture@ssh.fixture.test', 'python3 -I "$HOME/.local/lib/bili-watch-party/rtc_pair_host.py"']
assert args == expected
assert not any(k.startswith("VERCEL") for k in os.environ)
endpoint_flags = ["--compare-only"] if (root / "read-only-key").exists() else []
endpoint = "rtc_pair_host.py" if endpoint_flags else "rtc-pair-rehearsal-host.py"
with subprocess.Popen([sys.executable, "-I", str(root / ".local/lib/bili-watch-party" / endpoint), *endpoint_flags],
                      stdout=subprocess.PIPE, env={"HOME": str(root), "PATH": os.environ["PATH"],
                      "FIXTURE_STATE": str(root / "state")}) as endpoint:
    for frame in endpoint.stdout:
        if json.loads(frame).get("verb") == "done" and (root / "lose-ssh-completion").exists():
            (root / "lose-ssh-completion").unlink()
            sys.exit(255)
        sys.stdout.buffer.write(frame)
        sys.stdout.buffer.flush()
    sys.exit(endpoint.wait())
