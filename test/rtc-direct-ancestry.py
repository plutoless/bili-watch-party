"""Run in disposable Linux as root to test the installer as an unprivileged deployment account."""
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

uid = 12345
head = "a" * 40
frame = json.dumps({name: base64.b64encode(name.encode()).decode() for name in MODULES}).encode()
pin = hashlib.sha256(frame).hexdigest()
assert sys.platform == "linux" and os.geteuid() == 0
with tempfile.TemporaryDirectory() as tmp:
    home = Path(tmp)
    os.chown(home, uid, uid)
    home.chmod(0o750)
    share = home / ".local/share"
    share.mkdir(parents=True)
    for ancestor in (share.parent, share):
        ancestor.chmod(0o755)
    root = share / "bili-watch-party-deploy"
    root.mkdir(mode=0o700)
    os.chown(root, uid, uid)
    def install():
        return subprocess.run([sys.executable, "-IB", "-c", INSTALL, head, pin, *MODULES], input=frame,
                              env={"HOME":tmp}, user=uid, group=uid, extra_groups=[], capture_output=True)
    tools = root / "direct-tools"
    for mode, owner in ((0o775, 0), (0o755, uid+1)):
        share.chmod(mode)
        os.chown(share, owner, uid)
        assert install().returncode != 0 and not tools.exists()
    os.chown(share, 0, 0)
    share.chmod(0o755)
    share.rename(share.with_name("held"))
    share.symlink_to("held", target_is_directory=True)
    assert install().returncode != 0 and not tools.exists()
    share.unlink()
    share.with_name("held").rename(share)
    assert install().stdout == (pin+"\n").encode(), "Production-shaped root-owned ancestors rejected"
    for target in (root, tools, tools/head, tools/head/MODULES[0]):
        os.chown(target, 0, 0)
        assert install().returncode != 0
        os.chown(target, uid, uid)
    for target in (root, tools, tools/head):
        target.chmod(0o755)
        assert install().returncode != 0
        target.chmod(0o700)
    assert install().returncode == 0
print("Installer passed Linux non-root deployment, ancestor refusals, target ownership and repeat checks")
