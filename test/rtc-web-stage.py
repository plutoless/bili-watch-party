"""Exercise the protected web staging coordinator with synthetic custodian and provider data."""
import base64
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch

scripts = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(scripts))
spec = importlib.util.spec_from_file_location("stage", scripts / "stage-successor-web.py")
stage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stage)
head, tree = "1" * 40, "2" * 40
identity = dict(sourceSha=head, imageId="sha256:" + "3" * 64, manifestSha256="4" * 64)


def encoded(value):
    return base64.b64encode(json.dumps(value).encode()).decode()


approval = dict(head=head, tree=tree, dispatchNumber=7, publicationRun=123,
                build=encoded(dict(identity, platform="linux/amd64", uid=1000, positive="accepted",
                                   wrongDigest="refused", playbackReceipts=True)),
                publication=encoded(dict(identity, imageRef="ghcr.io/plutoless/bili-watch-party@sha256:" + "5" * 64,
                                         packageId="17650960")),
                prior="dpl_before", recipient="age1" + "q" * 58, target=dict.fromkeys(stage.TARGET, "fixture"))
for changes, environment in (({}, {}), ({"dispatchNumber": 6}, {}), ({"publication": "e30="}, {}),
                             ({"tree": head}, {}), ({}, {"VERCEL_TOKEN": ""}), ({}, {"GITHUB_RUN_ATTEMPT": "2"})):
    with tempfile.TemporaryDirectory() as scratch:
        env = dict(RUNNER_TEMP=scratch, RELEASE_SHA=head, GITHUB_SHA=head, GITHUB_RUN_ID="8",
                   GITHUB_RUN_NUMBER="7", GITHUB_RUN_ATTEMPT="1", VERCEL_TOKEN="synthetic",
                   STAGE_APPROVAL=json.dumps(approval | changes))
        calls = []
        def command(args, **kwargs):
            if args[0] == "git":
                return head + "\n" + tree + "\n"
            assert args == ["bash", "scripts/release.sh", "--stage-web"]
            assert "STAGE_APPROVAL" not in kwargs["env"] and kwargs["env"]["STAGE_PREDECESSOR"] == "dpl_before"
            Path(kwargs["env"]["STAGE_WEB_HASHES"]).write_text("a"*64 + "  index.html\n")
            calls.append(args)
            return "dpl_new\n"

        with patch.dict(os.environ, env | environment, clear=True), patch.object(stage.trust, "install_age"), \
             patch.object(stage.trust, "age_call", return_value=b"age-encryption.org/v1\nfixture"), \
             patch.object(stage.subprocess, "check_output", side_effect=command):
            try:
                stage.main()
            except (ValueError, RuntimeError):
                assert changes or environment
            artifact = Path(scratch) / "rtc-web-stage.age"
            assert len(calls) == int(not changes and not environment)
            assert artifact.exists() == bool(calls)
print("Protected staging coordinator passed six synthetic approval and custody cases")
