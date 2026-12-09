"""Fresh-process driver for the isolated release command fixture."""
import importlib.util
import json
import os
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("pair", Path(__file__).resolve().parents[1] / "scripts/rtc-pair-recovery.py")
pair = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pair)
root = Path(sys.argv[1])
intent = json.loads((root / "fixture-intent").read_text())
host = pair.ComposePair("existing-project", ["docker"])
web = pair.VercelPair("prj_fixture", "team_fixture", os.environ["WEB_ORIGIN"], "synthetic-vercel-token")
if sys.argv[2] == "observe":
    print(json.dumps(host.observe()))
elif sys.argv[2] == "prepare":
    pair.prepare(root, intent["generation"], intent["prior"], intent["candidate"], intent["snapshot"], host, web)
else:
    pair.transition(root, sys.argv[3], host, web, recovery=sys.argv[2] == "recover")
