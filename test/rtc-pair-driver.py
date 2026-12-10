"""Fresh-process driver for the isolated release command fixture."""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import rtc_pair_transport as transport

import rtc_pair_recovery as pair

root = Path(sys.argv[1])
intent = json.loads((root / "fixture-intent").read_text())
if sys.argv[2] == "observe":
    host = pair.ComposePair("existing-project", ["docker", "--host", "unix:///var/run/docker.sock"])
    state = json.loads(Path(os.environ["FIXTURE_STATE"]).read_text())
    host.snapshots = [(state[key]["caddy"]["Config"]["Labels"]["com.docker.compose.project.working_dir"], intent[snapshot])
                      for key, snapshot in (("retained", "snapshot"), ("successor", "candidateSnapshot"))]
    print(json.dumps(host.observe()))
else:
    web = pair.VercelPair("prj_fixture", "team_fixture", os.environ["WEB_ORIGIN"], os.environ["VERCEL_TOKEN"])
    mode = sys.argv[2]
    revision = (os.environ["RELEASE_SHA"], intent["qualification"]["tree"])
    if mode == "wrong-release":
        mode, revision = "compare", ("0" * 40, revision[1])
    transport.coordinate(mode, sys.argv[3], intent["prior"]["web"], intent["candidate"]["web"], web,
                         user="fixture", host="ssh.fixture.test", port=2222, key=root / "key", known_hosts=root / "pins", revision=revision)
