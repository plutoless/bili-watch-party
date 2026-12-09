"""Fresh-process driver for the isolated release command fixture."""
import importlib.util
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import rtc_pair_transport as transport

spec = importlib.util.spec_from_file_location("pair", Path(__file__).resolve().parents[1] / "scripts/rtc_pair_recovery.py")
pair = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pair)
root = Path(sys.argv[1])
intent = json.loads((root / "fixture-intent").read_text())
host = pair.ComposePair("existing-project", ["docker"])
web = pair.VercelPair("prj_fixture", "team_fixture", os.environ["WEB_ORIGIN"], "synthetic-vercel-token")
if sys.argv[2] == "observe":
    print(json.dumps(host.observe()))
else:
    transport.coordinate(sys.argv[2], sys.argv[3], intent["prior"]["web"], intent["candidate"]["web"], web,
                         user="fixture", host="ssh.fixture.test", port=2222, key=root / "key", known_hosts=root / "pins")
