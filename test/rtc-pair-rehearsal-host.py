"""Endpoint for the disposable transport rehearsal only; never install on a release host."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from rtc_pair_transport import host_session
home = Path.home()
host_session(home / ".local/share/bili-watch-party-deploy", home / ".config/bili-watch-party/rtc-pair-approvals",
             ["docker", "--host", "unix:///var/run/docker.sock"])
