"""Direct placement admission uses the serving snapshot and refuses drift before invoking a pull."""
import hashlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import rtc_direct_predecessor as direct

tree = "a"*40
commit = "tree " + tree + "\n\nfixture\n"
head = hashlib.sha1(f"commit {len(commit)}\0{commit}".encode()).hexdigest()
prior = {"release": "1"*40}
for mismatch in (False, True):
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root/"compose-project").write_text("fixture")
        web = Mock()
        web.observe.return_value = {"release":"other"}
        with patch("rtc_publication_receipt.validated"), patch("rtc_cache_host.place") as place:
            def run():
                return direct.capture_and_place(root,root,root,[],web,prior,{},head=head,tree=tree,commit=commit,
                    server_hashes={},receipts=[b"qualified",b"published"],reader="fixture",credential="reader",token="synthetic")
            if mismatch:
                try: run()
                except RuntimeError as exc: assert str(exc) == "Active release or alias drift"
                else: raise AssertionError("Accepted alias drift")
                place.assert_not_called()
                assert not (root/"active").exists()
            else:
                with patch.object(direct,"capture",return_value={"prior":{"app":{"release":prior["release"]}}, "snapshot":{"sha256":"fixture"}}):
                    result = run()
                place.assert_called_once()
                record = json.loads((root/result["generation"]).read_bytes())
                assert record["prior"]["app"] == prior and record["snapshot"]["sha256"] == "fixture"
                assert "synthetic" not in (root/result["generation"]).read_text()
print("Observed predecessor carried to placement and alias drift refused before pull")

import base64
prior = dict(id="dpl_old", release="1"*40, origin="https://example.invalid", project="prj_fixture")
candidate = dict(prior, id="dpl_new", release=head)
approved = dict(head=head, tree=tree, prior=prior["id"], publicationRun=7, target=dict(
    WEB_ORIGIN=prior["origin"], VERCEL_PROJECT_ID=prior["project"], API_ORIGIN="https://api.example.invalid"),
    build="YQ==", publication="Yg==")
raw = json.dumps(approved).encode()
stage = dict(approvalSha256=direct.pair.digest(raw), head=head, tree=tree, prior=prior["id"], candidate=candidate["id"],
             publicationRun=7, apiOrigin=approved["target"]["API_ORIGIN"],
             webHashes={k:"0"*64 for k in ("index.html","xgplayer.js","assets/entry-a.js","assets/room-rtc-b.js")})
for mismatch in (True, False):
    with TemporaryDirectory() as tmp:
        home = Path(tmp)
        (home/".config/bili-watch-party").mkdir(parents=True)
        (home/".local/share/bili-watch-party-deploy").mkdir(parents=True, mode=0o700)
        (home/("c"*64)).write_text("{}")
        (home/("c"*64)).chmod(0o600)
        req = dict(stage=dict(stage, candidate="dpl_wrong") if mismatch else stage, prior=prior, candidate=candidate,
                   approval=base64.b64encode(raw).decode(), composeHashes={}, serverHashes={}, commit=commit, reader="fixture", credential="reader", token="synthetic")
        web = Mock()
        web.request.side_effect = [candidate, prior]
        with patch.object(direct,"capture_and_place",return_value=dict(generation="c"*64)) as placement, \
             patch("rtc_successor_plan.seal",return_value=("e"*64,b"fixture")) as seal, patch("rtc_successor_plan.install") as install:
            try:
                result = direct.prepare_direct(home,home,[],web,req,head=head,tree=tree)
            except RuntimeError:
                assert mismatch
                placement.assert_not_called()
                seal.assert_not_called()
                install.assert_not_called()
            else:
                assert not mismatch and result == {"digest": "e"*64} and placement.call_args.kwargs["receipts"] == [b"a",b"b"]
                assert seal.call_args.args[3:5] == (stage,raw)
                install.assert_called_once()
print("Direct stage validation, placement and sealed-plan handoff passed with synthetic dependencies")

# Exercise capture from live-shaped labels and inventory through a private rollback file.
with TemporaryDirectory() as tmp:
    home = Path(tmp).resolve()
    root, config, storage = [home/name for name in ("deploy", "config", "private")]
    for directory in (root, config, storage):
        directory.mkdir(mode=0o700)
    wd = root/"releases"/"fixture"
    wd.mkdir(parents=True)
    (config/"compose-project").write_text("fixture")
    (config/"compose.env").touch(mode=0o600)
    hashes = {}
    paths = []
    for name in direct.COMPOSE_FILES:
        path = wd/name
        path.write_text(name)
        hashes[name] = direct.pair.digest(path.read_bytes())
        paths.append(str(path))
    labels = {direct.pair.PREFIX+"project.working_dir":str(wd), direct.pair.PREFIX+"project.config_files":",".join(paths)}
    def service(name):
        return dict(Id=name, HostConfig={"NetworkMode":"bridge"},Config=dict(Labels=labels,Image=name,
                    Env=["RELEASE_SHA="+prior["release"], "BILI_RTC_RUNTIME=owned", "AGORA_APP_ID="+"a"*32,
                         "AGORA_APP_CERTIFICATE="+"b"*32]),
                    Mounts=[dict(Destination="/data",Type="volume",Name=name)])
    app,caddy = service("app"),service("caddy")
    caddy_file = wd/"Caddyfile"
    caddy_file.write_bytes(b"fixture caddy")
    hashes["Caddyfile"] = direct.pair.digest(caddy_file.read_bytes())
    caddy["Mounts"].append(dict(Destination="/etc/caddy/Caddyfile",Type="bind",RW=False,Source=str(caddy_file)))
    preview = dict(Id="preview",HostConfig=dict(NetworkMode="host"))
    host = Mock()
    host.inventory.return_value = {v["Id"]:v for v in (app,caddy,preview)}
    host.original_services.return_value = app,caddy
    host.identify.return_value = dict(daemon="daemon",app={"mounts":[["/data","volume","app",True]]},
                                     caddy={"mounts":[["/data","volume","caddy",True]]})
    host.placement_store.return_value = "containerd"
    host.run.side_effect = lambda *args: json.dumps([{"Name":args[-1]}]).encode() if args[0]=="volume" else ((hashes["Caddyfile"]+"  /etc/caddy/Caddyfile").encode() if args[0]=="exec" else b"rendered")
    web = Mock()
    web.observe.return_value = prior
    with patch.object(direct.pair,"ComposePair",return_value=host), patch.object(direct,"verify_prior") as verify, \
         patch("subprocess.run",return_value=Mock(stdout=b"private render")) as render:
        result = direct.capture(root,config,storage,["docker"],web,prior,hashes)
        assert result["serviceIds"] == ["app","caddy"] and set(result["volumes"]) == {"app","caddy"}
        assert Path(result["snapshot"]["path"]).read_bytes() == b"private render"
        assert render.call_args.kwargs["env"]["RELEASE_SHA"] == prior["release"]
        host.rollback_command.assert_called_once()
        verify.assert_called_once()
        (storage/"predecessor.json").unlink()
        host.inventory.return_value = {"app": app, "caddy": caddy}
        isolated = direct.capture(root,config,storage,["docker"],web,prior,hashes)
        assert isolated["preview"] is None and isolated["serviceIds"] == ["app", "caddy"]
        (storage/"predecessor.json").unlink()
        host.rollback_command.side_effect = RuntimeError("Compose service configuration changed")
        try: direct.capture(root,config,storage,["docker"],web,prior,hashes)
        except RuntimeError as exc: assert "configuration changed" in str(exc)
        else: raise AssertionError("Accepted render mismatch")
        assert not (storage/"predecessor.json").exists()
        retained_dir = config/"direct-fixture"
        retained_dir.mkdir(mode=0o700)
        frozen = retained_dir/"candidate-fixture.json"
        frozen.write_bytes(b"frozen prior")
        frozen.chmod(0o600)
        approvals = config/"rtc-pair-approvals"
        approvals.mkdir(mode=0o700)
        plan = json.dumps(dict(candidate=dict(web=prior), candidateSnapshot=dict(path=str(frozen),
                          sha256=direct.pair.digest(frozen.read_bytes()), effective=direct.pair.digest(b"rendered")))).encode()
        direct.write_private_bytes(approvals/direct.pair.digest(plan), plan)
        labels[direct.pair.PREFIX+"project.config_files"] = str(frozen)
        host.rollback_command.side_effect = None
        render.reset_mock()
        observed = direct.capture(root,config,storage,["docker"],web,prior,hashes)
        assert Path(observed["snapshot"]["path"]).read_bytes() == b"frozen prior"
        render.assert_not_called()
        app["Config"]["Env"].pop()
        try: direct.capture(root,config,storage,["docker"],web,prior,hashes)
        except RuntimeError as exc: assert str(exc) == "Serving RTC signing configuration unavailable"
        else: raise AssertionError("Missing serving signer admitted")


    caddy_file.write_bytes(b"changed after admission")
    real = direct.pair.ComposePair("fixture", [])
    try: real.render_snapshot(str(wd), observed["snapshot"])
    except RuntimeError as exc: assert str(exc) == "Retained Caddyfile changed"
    else: raise AssertionError("Accepted changed Caddyfile before replay")

# Docker can change the enumeration order of otherwise identical preview mounts.
from copy import deepcopy

mounts = [dict(Destination="/z", Source="/synthetic/z", RW=False),
          dict(Destination="/a", Source="/synthetic/a", RW=True)]
preview = dict(Id="preview", Name="/preview", Image="image", Config={}, HostConfig={"NetworkMode":"host"},
               Mounts=mounts, RestartCount=0, State={"Running":True, "StartedAt":"first"})
pin = direct.pair.ComposePair.preview_pin
reordered = dict(preview, Mounts=list(reversed(mounts)))
assert pin(preview) == pin(reordered)
for key, value in (("Source","/other"), ("Destination","/elsewhere"), ("RW",True)):
    changed = deepcopy(preview)
    changed["Mounts"][0][key] = value
    assert pin(changed) != pin(preview)
assert pin(dict(preview, RestartCount=1)) != pin(preview)
legacy = direct.pair.digest(json.dumps(["preview", "/preview", "image", {}, {"NetworkMode":"host"},
                                        mounts, 0, "first"], sort_keys=True).encode())
assert legacy == pin(preview, legacy=True)
print("Preview pin tolerates mount reordering and detects mount and restart drift")

host = direct.pair.ComposePair("fixture", [], intent={"preview":{"id":"preview", "identity":legacy}})
owned = {}
for service in ("app", "caddy"):
    labels = {direct.pair.PREFIX + k: v for k, v in {
        "service":service, "project":"fixture", "oneoff":"False", "container-number":"1"}.items()}
    owned[service] = {"Name":f"/fixture-{service}-1", "Config":{"Labels":labels}}
assert host.original_services(dict(owned, preview=preview), healthy=False) == (owned["app"], owned["caddy"])
host.intent["preview"]["identity"] = pin(preview)
assert host.original_services(dict(owned, preview=reordered), healthy=False) == (owned["app"], owned["caddy"])
try:
    host.original_services(dict(owned, preview=changed), healthy=False)
except RuntimeError as exc:
    assert str(exc) == "Approved preview changed"
else:
    raise AssertionError("Accepted changed preview mount")

def reject_inventory(inventory, expected):
    try:
        host.original_services(inventory, healthy=True)
    except RuntimeError as exc:
        assert str(exc) == expected
    else:
        raise AssertionError("Accepted unexpected deployment inventory")

reject_inventory(owned, "Approved preview changed")
host.intent = {"preview": None}
reject_inventory(dict(owned, preview=preview), "Ambiguous live service")
for service, item in owned.items():
    item["Id"] = service
    item["Config"]["Labels"].update({direct.pair.PREFIX + k: v for k, v in {
        "project.working_dir":"/fixture", "project.config_files":"/fixture/compose.yaml",
        "config-hash":"a"*64}.items()})
owned["caddy"]["HostConfig"] = {"NetworkMode":"container:app"}
with patch.object(host, "run") as run:
    version = b"2.40.3+ds2-0ubuntu2"
    run.side_effect = [version, b'[{"address":"127.0.0.1:3000"}]']
    assert host.original_services(owned, healthy=True) == (owned["app"], owned["caddy"])
    run.side_effect = [version, b'[]']
    reject_inventory(owned, "Ambiguous serving upstream")
    run.side_effect = [b"unknown"]
    reject_inventory(owned, "Unqualified Compose preview isolation")
    run.side_effect = [version]
    owned["caddy"]["HostConfig"]["NetworkMode"] = "container:foreign"
    reject_inventory(owned, "Ambiguous serving namespace")
    run.side_effect = [version]
    del owned["app"]["Config"]["Labels"][direct.pair.PREFIX+"config-hash"]
    reject_inventory(owned, "Ambiguous Compose ownership")
print("Two-service deployment enforces stable inventory, ownership, version, namespace and upstream")

# The coordinator prints only a fixed diagnostic, even for a malformed peer frame.
import contextlib
import io
import rtc_direct_coordinator as coordinator

def check_reply(reply, expected, *, alias_failure=False):
    stream = io.StringIO()
    process = Mock()
    process.stdin = io.BytesIO()
    process.stdout = io.BytesIO(reply)
    web = Mock(team="team")
    web.immutable_ready.side_effect = RuntimeError("private detail")
    web.observe.side_effect = [prior, RuntimeError("private detail")] if alias_failure else [prior]
    meta = dict(approved, target=dict(approved["target"], VERCEL_ORG_ID="team"))
    approval_bytes = json.dumps(meta)
    direct_approval = dict(prior=prior, candidate=candidate, credential="publisher", reader="plutoless",
                           stage=dict(stage, approvalSha256=direct.pair.digest(approval_bytes.encode())))
    env = dict(WRITER_MODE="owner-main", VERCEL_AUTOMATION_BYPASS_SECRET="synthetic", GITHUB_RUN_ID="76", STAGE_APPROVAL=approval_bytes, CACHE_CREDENTIAL="publisher",
               CACHE_TOKEN="synthetic", DEPLOY_SSH_USER="fixture", DEPLOY_SSH_HOST="fixture", DEPLOY_SSH_PORT="")
    with patch.object(coordinator, "validated"), patch.object(coordinator, "pinned_ssh"), \
         patch.object(coordinator.subprocess, "check_output", return_value=b"fixture"), \
         patch.object(coordinator.subprocess, "Popen") as popen, contextlib.redirect_stderr(stream):
        popen.return_value.__enter__.return_value = process
        try:
            coordinator.prepare(env, direct_approval, head, tree, web, lambda: None, key=None, pins=None)
        except RuntimeError:
            pass
        else:
            raise AssertionError("Unexpected direct preparation success")
    assert stream.getvalue().strip() == expected

check_reply(b'{"generation":"76","verb":"private-source-config-error"}\n',
            "Candidate private source backup configuration is incomplete or invalid.")
for phase in coordinator.PLACEMENT_PHASES:
    check_reply(json.dumps(dict(generation="76", verb="placement-failure", phase=phase)).encode()+b"\n",
                "Direct placement check failed: "+phase)
check_reply(b'{"generation":"76","verb":"placement-failure","phase":"private detail"}\n', "")
check_reply(b'incomplete', "Direct preparation: incomplete SSH frame")
check_reply(b'{"generation":"76","verb":"observe"}\n', "Direct preparation: official alias readback failed",
            alias_failure=True)

check_reply(b'{"generation":"76","verb":"ready","deployment":"dpl_new"}\n',
            "Direct preparation: immutable READY readback failed")
