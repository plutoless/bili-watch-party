"""Protected read-only coordinator. The private generation pin stays off the command line."""
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory

from rtc_pair_recovery import VercelPair, require
from rtc_pair_transport import coordinate


def main():
    env = os.environ
    release = env["REVIEWED_SUCCESSOR"]
    require(re.fullmatch("[0-9a-f]{40}", release) and release == env["GITHUB_SHA"], "Invalid release")
    git = lambda *args: subprocess.check_output(["git", *args], text=True).strip()
    require(git("rev-parse", "HEAD") == release and
            git("ls-remote", "--exit-code", "origin", "refs/heads/main") == release + "\trefs/heads/main",
            "Main revision changed")
    web = VercelPair(env["VERCEL_PROJECT_ID"], env["VERCEL_ORG_ID"], env["WEB_ORIGIN"], env["VERCEL_TOKEN"])
    with TemporaryDirectory() as directory:
        key, pins = (Path(directory) / name for name in ("key", "pins"))
        for dest, source in ((key, "DEPLOY_SSH_KEY"), (pins, "DEPLOY_SSH_KNOWN_HOSTS")):
            dest.write_text(env[source] + "\n")
            dest.chmod(0o600)
        coordinate("compare", env["SUCCESSOR_GENERATION"], None, None, web, user=env["DEPLOY_SSH_USER"],
                   host=env["DEPLOY_SSH_HOST"], port=int(env["DEPLOY_SSH_PORT"] or 22), key=key, known_hosts=pins,
                   revision=(release, git("rev-parse", "HEAD^{tree}")))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        raise SystemExit("Protected successor comparison refused") from None
    print("Approved private successor and observed predecessor match")
