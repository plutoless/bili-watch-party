"""Exercise the exact SSH installer with disposable files and a synthetic home."""
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from rtc_direct_tools import INSTALL, MODULES

with tempfile.TemporaryDirectory() as temp:
    root = Path(temp) / ".local/share/bili-watch-party-deploy"
    root.mkdir(mode=0o700, parents=True)
    head = "a"*40
    frame = json.dumps({name: base64.b64encode(name.encode()).decode() for name in MODULES}).encode()
    pin = hashlib.sha256(frame).hexdigest()
    def install(data):
        return subprocess.run([sys.executable, "-IB", "-c", INSTALL, head, pin, *MODULES],
                              input=data, capture_output=True, env=dict(os.environ, HOME=temp))
    assert install(frame+b"x").returncode != 0
    target = root / "direct-tools" / head
    assert not target.exists()
    assert install(frame).stdout == (pin+"\n").encode()
    inode = target.stat().st_ino
    assert install(frame).returncode == 0 and target.stat().st_ino == inode
    (target / MODULES[0]).chmod(0o600)
    assert install(frame).returncode != 0
print("Exact module installation, repeat, transfer drift and permission refusal passed")
