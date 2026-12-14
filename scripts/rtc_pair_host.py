"""Fixed host endpoint, provisioned only by a future reviewed admission transport."""
from pathlib import Path
import sys

# Python isolated mode excludes both the user site and the script directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from contextlib import redirect_stdout
import release_cleanup
from rtc_pair_transport import OPERATIONS, host_session

if __name__ == "__main__":
    direct = tuple(sys.argv[2:]) if sys.argv[1:2] == ["--direct-writer"] and len(sys.argv) == 6 else None
    if direct is None and sys.argv[1:] not in (["--compare-only"], ["--approved-writer"]):
        raise SystemExit(2)
    allowed = ("compare",) if sys.argv[1:] == ["--compare-only"] else OPERATIONS
    home = Path.home()
    writer_mode = direct is not None or sys.argv[1:] == ["--approved-writer"]

    def after_commit(revision):
        # Stdout is the authenticated JSON protocol. Maintenance evidence goes to stderr.
        with redirect_stdout(sys.stderr):
            return release_cleanup.run(home, expected=revision)

    host_session(home / ".local/share/bili-watch-party-deploy", home / ".config/bili-watch-party/rtc-pair-approvals",
                 ["docker", "--host", "unix:///var/run/docker.sock"], allowed=allowed, writer=writer_mode, direct=direct,
                 after_commit=after_commit if writer_mode else None)
