"""Private coordinator for the dedicated fixed cache command; no workflow dispatch."""
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory

from rtc_pair_recovery import VercelPair, require, private
from rtc_trial_receipt import require_absent, write_private_bytes
from rtc_pair_transport import pinned_ssh, receive, send

REMOTE = 'python3 -I "$HOME/.local/lib/bili-watch-party/rtc_cache_host.py"'


def coordinate(generation, release, tree, reader, expected_web, observe, *, user, host, port, key, known_hosts):
    require(re.fullmatch("[0-9a-f]{64}", generation) and re.fullmatch("[0-9a-f]{40}", release) and
            re.fullmatch("[0-9a-f]{40}", tree) and re.fullmatch("ghp_[A-Za-z0-9]{1,100}", reader),
            "Invalid cache request")
    def checked_web():
        current = observe()
        require(current == expected_web, "Web predecessor changed")
        return current

    checked_web()
    args = pinned_ssh(user, host, port, key, known_hosts, REMOTE)
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          env={"PATH": os.environ["PATH"], "LC_ALL": "C"}) as ssh:
        try:
            send(ssh.stdin, dict(operation="cache", generation=generation, release=release, tree=tree, token=reader))
            # Host observes before registry inspection, immediately before pull and after loader verification.
            for _ in range(3):
                require(receive(ssh.stdout) == dict(generation=generation, verb="observe"), "Unexpected cache callback")
                send(ssh.stdin, dict(generation=generation, result=checked_web()))
            require(receive(ssh.stdout) == dict(generation=generation, verb="done"), "Cache placement unconfirmed")
            ssh.stdin.close()
            require(ssh.stdout.read(1) == b"" and ssh.wait() == 0, "Cache placement unconfirmed")
        finally:
            ssh.stdin.close()
            ssh.stdout.close()
    return dict(generation=generation, release=release, tree=tree, web=expected_web)


def place_and_retain(directory, generation, *args, **kwargs):
    require(directory.is_absolute() and directory == directory.resolve() and
            not any((p / ".git").exists() for p in (directory, *directory.parents)) and
            re.fullmatch("[0-9a-f]{64}", generation), "Invalid private placement destination")
    private(directory, 0o700)
    target = directory / ("cache-placement-" + generation + ".json")
    require_absent(target)
    receipt = coordinate(generation, *args, **kwargs)
    write_private_bytes(target, json.dumps(receipt, sort_keys=True, separators=(",", ":")).encode())



def main():
    env = os.environ
    head, tree = subprocess.check_output(["git", "rev-parse", "HEAD", "HEAD^{tree}"], text=True).splitlines()
    require(head == env["GITHUB_SHA"] == env["REVIEWED_SUCCESSOR"] and
            subprocess.check_output(["git", "ls-remote", "--exit-code", "origin", "refs/heads/main"], text=True)
            == head + "\trefs/heads/main\n", "Current revision changed")
    expected = json.loads(env["CACHE_PRIOR_WEB"])
    web = VercelPair(env["VERCEL_PROJECT_ID"], env["VERCEL_ORG_ID"], env["WEB_ORIGIN"], env["VERCEL_TOKEN"])
    with TemporaryDirectory() as directory:
        key, pins = (Path(directory) / name for name in ("key", "known_hosts"))
        for path, var in ((key, "RTC_SUCCESSOR_CACHE_KEY"), (pins, "DEPLOY_SSH_KNOWN_HOSTS")):
            require(env[var].strip(), "Missing SSH pin or dedicated key")
            path.write_text(env[var] + "\n")
            path.chmod(0o600)
        place_and_retain(Path(env["CACHE_RECEIPT_DIRECTORY"]), env["CACHE_GENERATION"], head, tree, env["GHCR_PULL_TOKEN"], expected, web.observe,
                   user=env["DEPLOY_SSH_USER"], host=env["DEPLOY_SSH_HOST"], port=int(env["DEPLOY_SSH_PORT"] or 22),
                   key=key, known_hosts=pins)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        raise SystemExit("Cache receipt unavailable; reconcile placement before retry") from None
    print("Approved cache placement verified")
