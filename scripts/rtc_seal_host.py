"""Fixed administrative seal command. Input records must be installed by the approval custodian."""
from functools import partial
from pathlib import Path
import json
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from rtc_candidate_snapshot import candidate_render
from rtc_pair_recovery import locked, private, read, require
from rtc_pair_transport import private_record, receive, send, WebChannel
from rtc_successor_plan import install, seal


def main(home):
    request = receive(sys.stdin.buffer)
    require(set(request) == {"operation", "generation", "placementSha256"} and request["operation"] == "seal", "Invalid seal request")
    generation = request["generation"]
    config = home / ".config/bili-watch-party"
    records = config / "rtc-cache-approvals"
    private(records, 0o700)
    cache = private_record(records, generation)
    custody = config / "rtc-seal-inputs" / generation
    private(custody, 0o700)
    policy = read(custody / "policy")
    stage = read(custody / "stage.json")
    raw = custody / "stage-approval.json"
    private(raw, 0o600)
    web = WebChannel(generation)
    root = home / ".local/share/bili-watch-party-deploy"
    render = partial(candidate_render, custody, records, cache, ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock"])
    pin, data = seal(root, records, custody / ("cache-placement-" + generation + ".json"), stage,
                     raw.read_bytes(), web, lambda deployment: web.request("ready", deployment=deployment),
                     render, placement_sha256=request["placementSha256"], exclusive_writers=policy["exclusiveWriters"])
    with locked(root):
        install(config / "rtc-pair-approvals", records, pin, data)
    send(sys.stdout.buffer, {"generation": generation, "verb": "sealed", "digest": pin})


if __name__ == "__main__":
    try:
        require(len(sys.argv) == 1, "Unexpected arguments")
        main(Path.home())
    except Exception:
        raise SystemExit("Sealing incomplete") from None
