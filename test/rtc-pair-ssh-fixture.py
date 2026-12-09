#!/usr/bin/env python3
"""Execute the host endpoint locally with a distinct environment and private home."""
import os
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
os.execve(sys.executable, [sys.executable, "-I", str(root / ".local/lib/bili-watch-party/rtc_pair_host.py")],
          {"HOME": str(root), "PATH": os.environ["PATH"], "FIXTURE_STATE": str(root / "state")})
