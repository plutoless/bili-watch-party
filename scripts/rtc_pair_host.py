"""Fixed host endpoint, provisioned only by a future reviewed admission transport."""
from pathlib import Path
import sys

# Python isolated mode excludes both the user site and the script directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from rtc_pair_transport import host_session

if __name__ == "__main__":
    home = Path.home()
    host_session(home / ".local/share/bili-watch-party-deploy", home / ".config/bili-watch-party/rtc-pair-approvals",
                 ["docker", "--host", "unix:///var/run/docker.sock"])
