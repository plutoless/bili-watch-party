"""Offline command-boundary checks for the sealed successor delivery path."""
from contextlib import redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import MagicMock, Mock, patch

scripts = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(scripts))
from rtc_candidate_snapshot import candidate_render
from rtc_private_sources import PrivateSourceConfigError, requested_settings
import rtc_pair_recovery as pair
import rtc_pair_transport as transport
spec = importlib.util.spec_from_file_location("writer", scripts / "write-rtc-successor.py")
writer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(writer)

head, tree, manifest = "a"*40, "b"*40, "c"*64
ref = "ghcr.io/plutoless/bili-watch-party@sha256:"+"d"*64
config = "sha256:"+"e"*64
ident = dict(image="prior-image",directory="fixture", mounts=[["/data","volume","data",True]], config="old")
prior = dict(app=dict(ident),caddy=dict(ident),daemon="daemon",project="project")
pub = dict(imageRef=ref,imageId=config,sourceSha=head,manifestSha256=manifest)
model = {"services":{"app":{"entrypoint":["node","/app/src/server.js"],"image":"prior", "healthcheck":{"test":["CMD","check-release"]},
                            "environment":{"BILI_RTC_RUNTIME":"owned","BILI_RTC_RUNTIME_SHA256":"old"}},
                     "caddy":{"image":"caddy-digest","network_mode":"service:app",
                              "depends_on":{"app":{"condition":"service_started","required":True}}}}}
with TemporaryDirectory() as tmp:
    root=Path(tmp)
    data=json.dumps(pub).encode()
    published=pair.digest(data)
    (root/published).write_bytes(data)
    (root/published).chmod(0o600)
    cache=dict(prior=prior,published=published,release=head,store="classic",snapshot={"path":"prior"})
    calls=[]
    def docker(*args):
        calls.append(args)
        if args[:2]==("image","inspect"):
            return json.dumps({"Env":["RELEASE_SHA="+head]}).encode()
        assert args[0]=="compose" and "config" in args and not {"up","run","create"} & set(args)
        if "--format" in args:
            return Path(args[args.index("-f")+1]).read_bytes()
        return (args[-1]+" "+"0"*64).encode()
    real_run = subprocess.run
    def run_app_check(args, **kwargs):
        assert args[:2] == ["docker", "run"] and "--network=none" in args and "--pull=never" in args
        assert args[args.index("--entrypoint")+1:args.index("--input-type=module")] == ["node", ref]
        assert b"synthetic-id" not in kwargs["input"] and b"fixture$secret" not in kwargs["input"]
        return real_run(["node", *args[args.index("--input-type=module"):]], cwd=scripts.parent, **kwargs)
    with patch("rtc_private_sources.subprocess.run", side_effect=run_app_check), \
         patch.object(pair.ComposePair,"run",side_effect=docker), \
         patch.object(pair.ComposePair,"verify_placed_image") as placed, \
         patch.object(pair.ComposePair,"render_snapshot",return_value=(["compose","-f","previous"],model)), \
         patch.object(pair.ComposePair,"rollback_command"), patch.object(pair.ComposePair,"validate_marker"):
        host, projected, snapshot=candidate_render(root,root,cache,["docker"],"1"*64,{"nonce":"1"*64})
        assert projected["app"]["image"]==config and projected["app"]["ref"]==ref and projected["caddy"]["image"]==prior["caddy"]["image"]
        artifact=json.loads(Path(snapshot["path"]).read_bytes())
        assert artifact["services"]["app"]["labels"][pair.NONCE_LABEL]=="1"*64
        assert artifact["services"]["caddy"] == dict(image="caddy-digest", network_mode="service:app",
            depends_on={"app":{"condition":"service_healthy","required":True}})
        placed.assert_called_once()
        model["services"]["app"]["environment"]["R2_BUCKET"] = "public-fixture"
        _, _, local = candidate_render(root, root, cache, ["docker"], "2"*64, {"nonce":"2"*64}, private_sources={})
        assert local["privateSourceMode"] == "local-only"
        local_env = json.loads(Path(local["path"]).read_bytes())["services"]["app"]["environment"]
        assert local_env["R2_BUCKET"] == "public-fixture" and not any(k.startswith("PRIVATE_SOURCE_") for k in local_env)
        private = {"PRIVATE_SOURCE_S3_ENDPOINT":"https://s3.fixture.invalid", "PRIVATE_SOURCE_S3_BUCKET":"private-fixture",
                   "PRIVATE_SOURCE_S3_ACCESS_KEY_ID":"synthetic-id", "PRIVATE_SOURCE_S3_SECRET_ACCESS_KEY":"fixture$$secret"}
        _, _, enabled = candidate_render(root, root, cache, ["docker"], "3"*64, {"nonce":"3"*64}, private_sources=private)
        assert enabled["privateSourceMode"] == "private-s3"
        saved = json.loads(Path(enabled["path"]).read_bytes())
        assert all(saved["services"]["app"]["environment"].get(k) == v for k, v in private.items())
        assert "PRIVATE_SOURCE_S3_SECRET_ACCESS_KEY" not in saved["services"]["caddy"].get("environment", {})
        with patch.object(pair.ComposePair, "render_snapshot", return_value=(["compose","-f","previous"], saved)):
            _, _, retained = candidate_render(root, root, cache, ["docker"], "4"*64, {"nonce":"4"*64}, private_sources={})
        assert retained["privateSourceMode"] == "private-s3"
        assert json.loads(Path(retained["path"]).read_bytes())["services"]["app"]["environment"] == saved["services"]["app"]["environment"]

        # The operator retired the old public domain and its blanket expiry rule.
        retired = "PRIVATE_SOURCE_RETIRED_R2_BUCKET"
        legacy = {"R2_ACCOUNT_ID":"a"*32, "R2_BUCKET":"public-fixture",
                  "R2_ACCESS_KEY_ID":"synthetic-id", "R2_SECRET_ACCESS_KEY":"fixture$$secret"}
        def request(inputs):
            def compose(args, **kwargs):
                keys = json.loads(kwargs["input"])["services"]["app"]["environment"]
                values = {k: inputs.get(k) for k in keys}
                return subprocess.CompletedProcess(args, 0, json.dumps({"services":{"app":{"environment":values}}}))
            with patch("rtc_private_sources.subprocess.run", side_effect=compose):
                return requested_settings(root, ["docker"])

        def migrate(settings, source, nonce):
            before = json.loads(Path(local["path"]).read_bytes())
            before["services"]["app"]["environment"].update(source)
            with patch.object(pair.ComposePair, "render_snapshot", return_value=(["compose","-f","previous"], before)):
                return candidate_render(root, root, cache, ["docker"], nonce*64, {"nonce":nonce*64}, private_sources=settings)[2]

        (root/"compose.env").touch(mode=0o600)
        migration = request({retired:"public-fixture"})
        moved = migrate(migration, legacy, "5")
        assert moved["privateSourceMode"] == "private-s3"
        moved_app = json.loads(Path(moved["path"]).read_bytes())["services"]["app"]["environment"]
        assert moved_app["PRIVATE_SOURCE_S3_ENDPOINT"] == "https://" + "a"*32 + ".r2.cloudflarestorage.com"
        assert moved_app["PRIVATE_SOURCE_S3_BUCKET"] == "public-fixture"
        assert moved_app["PRIVATE_SOURCE_S3_ACCESS_KEY_ID"] == "synthetic-id"
        assert moved_app["PRIVATE_SOURCE_S3_SECRET_ACCESS_KEY"] == "fixture$$secret"
        assert retired not in moved_app and not legacy.keys() & moved_app.keys()

        # A normal release retains the new binding without repeating the request.
        with patch.object(pair.ComposePair, "render_snapshot",
                          return_value=(["compose","-f","previous"], json.loads(Path(moved["path"]).read_bytes()))):
            kept = candidate_render(root, root, cache, ["docker"], "6"*64, {"nonce":"6"*64}, private_sources=request({}))[2]
        assert kept["privateSourceMode"] == "private-s3"
        assert json.loads(Path(kept["path"]).read_bytes())["services"]["app"]["environment"] == moved_app

        rejects = TestCase().assertRaises
        mac = {"MAC_PUBLISHER_KEY": "k"*43}
        direct = migrate(request(mac), moved_app, "a")
        assert direct["privateSourceMode"] == "mac-direct"
        services = json.loads(Path(direct["path"]).read_bytes())["services"]
        direct_env = services["app"]["environment"]
        assert direct_env["MAC_PUBLISHER_KEY"] == mac["MAC_PUBLISHER_KEY"]
        assert not any(k.startswith("PRIVATE_SOURCE_S3_") for k in direct_env)
        from_legacy = migrate(request(mac), legacy, "c")
        assert not legacy.keys() & json.loads(Path(from_legacy["path"]).read_bytes())["services"]["app"]["environment"].keys()
        rejects(PrivateSourceConfigError, migrate, private, direct_env, "d")
        assert "MAC_PUBLISHER_KEY" not in services["caddy"].get("environment", {})
        assert migrate(request({}), direct_env, "b")["privateSourceMode"] == "mac-direct"
        for invalid in ({"MAC_PUBLISHER_KEY": ""}, {"MAC_PUBLISHER_KEY": "x"*42},
                        {"MAC_PUBLISHER_KEY": "!"*43}, mac | private, mac | {retired:"public-fixture"}):
            with rejects(PrivateSourceConfigError):
                request(invalid)
        for other in ({"R2_BUCKET":"other"}, {"R2_ACCOUNT_ID":"invalid"}, {"R2_ACCESS_KEY_ID":""},
                      {"R2_SECRET_ACCESS_KEY":""}, {"R2_ACCESS_KEY_ID":" "},
                      {"R2_SECRET_ACCESS_KEY":"fixture-secret "}, private):
            rejects(PrivateSourceConfigError, migrate, migration, legacy | other, "7")
        for inputs in ({retired:""}, {retired:"public-fixture", **private}):
            rejects(PrivateSourceConfigError, request, inputs)
        # Matching names alone cannot retire a public bucket.
        dual_use = request(private | {"PRIVATE_SOURCE_S3_BUCKET":"public-fixture"})
        rejects(PrivateSourceConfigError, migrate, dual_use, legacy, "8")

site=pair.VercelPair("prj_fixture","team_fixture","https://fixture.invalid","fixture-token")
prior_web=dict(id="dpl_prior",release="1"*40,origin=site.origin,project=site.project)
candidate=dict(prior_web,id="dpl_candidate",release=head)
info=dict(id=candidate["id"],projectId=site.project,target="production",readyState="READY",url="fixture.vercel.app")
marker=('<meta name="watch-release" content="'+head+'">').encode()
with patch.object(site,"request",return_value=json.dumps(info).encode()), patch.object(subprocess,"run") as curl:
    curl.return_value.stdout=marker+b"\n200"
    assert site.immutable_ready(candidate["id"],"fixture-bypass")==candidate
    args=curl.call_args.args[0]
    assert args[-1]=="https://fixture.vercel.app/" and "fixture-token" not in str(curl.call_args)
with patch.object(site, "request", return_value=json.dumps(info).encode()), patch.object(subprocess, "run") as curl:
    curl.return_value.stdout = marker + b"\n302"
    try: site.immutable_ready(candidate["id"], "fixture-bypass", with_url=True)
    except RuntimeError: pass
    else: raise AssertionError("Accepted redirect with a release marker")
for delta in (dict(url="other.example.org"),dict(readyState="BUILDING"),dict(projectId="prj_other"),dict(id="dpl_other")):
    with patch.object(site,"request",return_value=json.dumps(info|delta).encode()), patch.object(subprocess,"run") as curl:
        try: site.immutable_ready(candidate["id"])
        except RuntimeError: pass
        else: raise AssertionError("Unscoped immutable read")
        curl.assert_not_called()

# A live alias alone cannot settle a previously accepted provider request.
with patch.object(site, "request") as read, patch("time.sleep") as pause:
    read.side_effect = [json.dumps(item).encode() for item in (
        dict(id=site.project, lastAliasRequest=dict(jobStatus="pending")),
        dict(id=site.project, lastAliasRequest=dict(jobStatus="failed")),
        dict(projectId=site.project, deploymentId=candidate["id"]), info)] + [marker]
    assert site.observe() == candidate
    pause.assert_called_once()
    assert [call.args[0] for call in read.call_args_list[:2]] == ["/v9/projects/" + site.project] * 2

approval=dict(head=head,tree=tree,operation="cutover",dispatchNumber=5,generation="f"*64,prior=prior_web,candidate=candidate)
env=dict(API_ORIGIN="https://api.fixture.invalid:9443",GITHUB_RUN_NUMBER="5",GITHUB_RUN_ATTEMPT="1",GITHUB_SHA=head,WRITER_MODE="cutover",
         VERCEL_PROJECT_ID=site.project,VERCEL_ORG_ID=site.team,WEB_ORIGIN=site.origin,VERCEL_TOKEN="synthetic",
         RTC_SUCCESSOR_WRITER_KEY="synthetic",DEPLOY_SSH_KNOWN_HOSTS="synthetic",DEPLOY_SSH_USER="synthetic",
         DEPLOY_SSH_HOST="fixture",DEPLOY_SSH_PORT="22")
for case in ("success","fence","lost","recover","attempt","stale","main","web","invalid-api","unreachable-api"):
    calls=[]
    def operate(op,*args,**kwargs):
        assert kwargs["writer"] and args[0:3]==(approval["generation"],prior_web,candidate)
        if op == "compare": assert kwargs["api_origin"] == settings["API_ORIGIN"]
        calls.append(op)
        if op=="promote" and case=="fence": raise pair.AliasFenceRefused("Foreign observation")
        if op=="recreate" and case=="lost": raise RuntimeError("Lost reply")
        if op == "compare": return prior_web["release"]
    def git(args,**kwargs):
        if args[1]=="rev-parse": return head+"\n"+tree+"\n"
        return ("0"*40 if case=="main" else head)+"\trefs/heads/main\n"
    def ready(deployment,*args):
        return {} if case=="web" else (prior_web if deployment==prior_web["id"] else candidate)
    mode="recover" if case=="recover" else "cutover"
    settings=env|dict(WRITER_MODE=mode, WRITER_APPROVAL=json.dumps(approval|dict(operation=mode)))
    if case=="invalid-api": settings["API_ORIGIN"] += "/foreign"
    if case=="attempt": settings["GITHUB_RUN_ATTEMPT"]="2"
    if case=="stale": settings["GITHUB_RUN_NUMBER"]="6"
    with patch.object(writer.rtc_live_checks,"backend", side_effect=RuntimeError("TLS unavailable") if case == "unreachable-api" else None),patch.object(writer,"coordinate",side_effect=operate),patch.object(writer.subprocess,"check_output",side_effect=git), \
         patch.object(pair.VercelPair,"immutable_ready",side_effect=ready):
        report = io.StringIO()
        try:
            with redirect_stdout(report): writer.run(settings)
        except RuntimeError: assert case != "success"
        else: assert case == "success"
    if case == "lost":
        last = report.getvalue().splitlines()[-1]
        assert f"Release {head}: recreate." in last
        assert f'backend {prior_web["release"]}, web {prior_web["release"]}' in last
    expected={"success":["compare","prepare","recreate","promote"],"lost":["compare","prepare","recreate"],"recover":[]}
    expected["unreachable-api"] = ["compare", "prepare", "recreate"]
    expected["fence"] = expected["success"]
    assert calls==expected.get(case,[])
print("Offline projection, private READY identity, writer dispatch and forward-only failure handling passed")

# A Compose child can outlive its writer. A later compare must wait for
# the inherited lock descriptor even after the releasing parent closes its copy.
with TemporaryDirectory() as tmp:
    root = Path(tmp)
    with pair.locked(root) as (_, lock_fd):
        with_child = subprocess.Popen(
            [sys.executable, "-c", "import sys; sys.stdin.buffer.read(1)"],
            stdin=subprocess.PIPE, pass_fds=(lock_fd,))
    try:
        contender = subprocess.Popen(
            [sys.executable, "-B", "-c",
             "import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); "
             "from rtc_pair_recovery import locked; print('waiting', flush=True); "
             "lock = locked(Path(sys.argv[2]), shared=True); lock.__enter__(); print('entered')",
             str(scripts), str(root)], stdout=subprocess.PIPE, text=True)
        try:
            assert contender.stdout.readline().strip() == "waiting"
            try: contender.wait(timeout=0.15)
            except subprocess.TimeoutExpired: pass
            else: raise AssertionError("Compare did not wait for the prior remote operation")
            with_child.communicate(input=b"x", timeout=5)
            output, _ = contender.communicate(timeout=5)
            assert contender.returncode == 0 and output.strip() == "entered"
        finally:
            contender.kill()
            contender.wait()
    finally:
        with_child.kill()
        with_child.wait()

# Inspect the actual first SSH frame from the writer's compare operation.
with patch.object(transport.subprocess, "Popen") as process:
    ssh = process.return_value.__enter__.return_value
    ssh.stdin = MagicMock()
    ssh.stdout = io.BytesIO(json.dumps(dict(generation=approval["generation"], verb="done")).encode() + b"\n")
    ssh.wait.return_value = 0
    transport.coordinate("compare", approval["generation"], prior_web, candidate, site,
                         user="fixture", host="fixture", port=22, key="key", known_hosts="pins",
                         revision=(head, tree), writer=True, api_origin=env["API_ORIGIN"])
    assert json.loads(ssh.stdin.write.call_args.args[0])["apiOrigin"] == env["API_ORIGIN"]

# A real provider scope error must reach the writer as a fence refusal.
with patch.object(transport.subprocess, "Popen") as process, patch.object(site, "request") as request:
    ssh = process.return_value.__enter__.return_value
    ssh.stdin = MagicMock()
    ssh.stdout = io.BytesIO(json.dumps(dict(generation=approval["generation"], verb="observe")).encode() + b"\n")
    request.side_effect = [json.dumps(dict(deploymentId=candidate["id"], projectId="foreign")).encode()]
    try:
        transport.coordinate("promote", approval["generation"], prior_web, candidate, site,
                             user="fixture", host="fixture", port=22, key="key", known_hosts="pins", writer=True)
    except pair.AliasFenceRefused:
        pass
    else:
        raise AssertionError("Provider scope error permitted compensation")
    assert request.call_count == 1

# A well-formed origin with a different port must fail the sealed host comparison.
with TemporaryDirectory() as tmp:
    root = Path(tmp)
    web_pair = dict(priorWeb=prior_web, candidateWeb=candidate)
    request = dict(operation="compare", release=head, tree=tree, generation="f"*64,
                   apiOrigin="https://api.fixture.invalid:9444", **web_pair)
    sealed = dict(prior=dict(host=prior, web=prior_web), candidate=dict(host=prior, web=candidate),
                  snapshot={}, candidateSnapshot={}, stageReceipt=dict(apiOrigin=env["API_ORIGIN"]))
    with patch.object(transport, "receive", return_value=request), patch.object(transport, "private_record", return_value=sealed), patch.object(pair, "locked") as lock:
        try: transport.host_session(root, root, [], writer=True)
        except RuntimeError as error: assert str(error) == "Unapproved API origin"
        else: raise AssertionError("Accepted a different approved port")
        lock.assert_not_called()

# Expiry between the final readback and promotion must leave zero provider writes.
with TemporaryDirectory() as tmp:
    root=Path(tmp)
    record=dict(generation="f"*64,phase="recreated",prior={"host":prior,"web":prior_web},
                candidate={"host":dict(prior,tag="candidate"),"web":candidate})
    pair.durable(root/"rtc-pair.json",record)
    host,web=Mock(),Mock()
    host.observe.return_value=record["candidate"]["host"]
    web.observe.return_value=prior_web
    try: pair.transition(root,"f"*64,host,web,window=Mock(side_effect=[None,RuntimeError("expired")]))
    except RuntimeError: pass
    else: raise AssertionError("Expired promotion")
    web.promote.assert_not_called()
    assert pair.read(root/"rtc-pair.json")["phase"]=="recreated"
assert subprocess.run([sys.executable,"-I",str(scripts/"rtc_pair_host.py")],capture_output=True).returncode==2

# Assignment and marker reads may converge on different requests.
with TemporaryDirectory() as tmp:
    root = Path(tmp)
    previous = {"host": prior, "web": prior_web}
    successor = {"host": dict(prior, tag="candidate"), "web": candidate}
    record = dict(generation=head, phase="recreated", prior=previous, candidate=successor, snapshot={})
    pair.durable(root / "rtc-pair.json", record)
    host, web = Mock(), Mock()
    host.observe.return_value = successor["host"]
    web.observe.side_effect = [prior_web, prior_web, dict(candidate, release=prior_web["release"]), candidate]
    with patch("time.sleep"):
        pair.transition(root, head, host, web)
    web.promote.assert_called_once_with(candidate)
    assert pair.read(root / "rtc-pair.json")["phase"] == "committed"

# A subsequent known observation must not turn a forward fence refusal into a write.
for observed, observed_host in ((dict(candidate, id="foreign"), successor["host"]), (candidate, prior),
                                (candidate, RuntimeError("Inventory unavailable"))):
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        pair.durable(root / "rtc-pair.json", dict(record, phase="recreated"))
        host, web = Mock(), Mock()
        host.observe.side_effect = [successor["host"], observed_host, successor["host"]]
        web.observe.side_effect = [prior_web, observed, candidate]
        try:
            pair.transition(root, head, host, web)
        except pair.AliasFenceRefused:
            pass
        else:
            raise AssertionError("Forward fence failure admitted")
        web.promote.assert_called_once_with(candidate)
        host.restore.assert_not_called()
        assert pair.read(root / "rtc-pair.json")["phase"] == "promoting"

# A verified recreation cannot legitimately return to the original backend.
with TemporaryDirectory() as tmp:
    journal = Path(tmp) / "rtc-pair.json"
    pair.durable(journal, dict(record, phase="recreated"))
    try:
        pair.verify_previous_run(journal, previous)
    except RuntimeError as error:
        assert str(error) == "Previous deployment state unconfirmed"
    else:
        raise AssertionError("Accepted a backend change after recreation")

# After acceptance, the final fence remains a single exact read.
with TemporaryDirectory() as tmp:
    root = Path(tmp)
    pair.durable(root / "rtc-pair.json", dict(record, phase="recreated"))
    host, web, accept = Mock(), Mock(), Mock()
    host.observe.side_effect = [successor["host"], successor["host"], RuntimeError("Lost final inventory")]
    web.observe.side_effect = [prior_web, candidate, candidate]
    try:
        pair.transition(root, head, host, web, acceptance=accept)
    except pair.AliasFenceRefused:
        pass
    else:
        raise AssertionError("Missing final inventory admitted")
    accept.assert_called_once_with()
    web.promote.assert_called_once_with(candidate)
    host.restore.assert_not_called()
    assert pair.read(root / "rtc-pair.json")["phase"] == "promoting"

# The direct deploy key supplies approval through the reviewed SSH command.
# A JSON frame alone cannot select direct authority.
with TemporaryDirectory() as tmp:
    root = Path(tmp)
    pin = "f" * 64
    prior_host = dict(prior, app=dict(ident, release=prior_web["release"], runtime="owned"))
    next_host = dict(prior, app=dict(ident, release=head, runtime="owned"))
    sealed = dict(prior=dict(host=prior_host, web=prior_web), candidate=dict(host=next_host, web=candidate),
                  snapshot={}, candidateSnapshot={}, qualification=dict(tree=tree), volumes={}, serviceIds=[],
                  store="containerd")
    request = dict(operation="prepare", generation=pin, priorWeb=prior_web, candidateWeb=candidate)
    for direct, accepted in [((pin, head, tree, "cutover"), True), ((pin, head, tree, "recover"), False),
                             (("0"*64, head, tree, "cutover"), False), ((pin, "0"*40, tree, "cutover"), False),
                             ((pin, head, "0"*40, "cutover"), False), (None, False)]:
        (root/"rtc-pair.json").unlink(missing_ok=True)
        with patch.object(transport, "receive", return_value=request), patch.object(transport, "private_record", return_value=sealed), \
             patch.object(transport, "verify_qualification"), patch.object(transport, "send"), \
             patch.object(pair, "ComposePair") as ctor, patch.object(transport.WebChannel, "observe", return_value=prior_web), \
             patch("rtc_cache_host.verify_prior"):
            ctor.return_value.intent = {"nonce": "1"*64}
            ctor.return_value.observe.return_value = prior_host
            ctor.return_value.placement_store.return_value = "containerd"
            try:
                transport.host_session(root, root, [], writer=True, direct=direct)
            except (RuntimeError, FileNotFoundError):
                assert not accepted
            assert (root/"rtc-pair.json").exists() == accepted

owner_env = env | dict(WRITER_APPROVAL=json.dumps(approval), GITHUB_EVENT_NAME="workflow_dispatch",
                       GITHUB_REF="refs/heads/main", GITHUB_REPOSITORY_ID="1468252491",
                       GITHUB_ACTOR="plutoless", GITHUB_TRIGGERING_ACTOR="plutoless", DEPLOY_SSH_KEY="old-deploy-key")
del owner_env["RTC_SUCCESSOR_WRITER_KEY"]
for actor in ("foreign", "plutoless"):
    calls = []
    def direct_call(op, *args, **kwargs):
        assert kwargs["direct_mode"] == "cutover" and kwargs["revision"] == (head, tree)
        assert kwargs["key"].read_text().strip() == "old-deploy-key"
        calls.append(op)
    with patch.object(writer.rtc_direct_tools, "deliver") as delivery, patch.object(writer.subprocess, "check_output", side_effect=git), patch.object(writer, "coordinate", side_effect=direct_call), \
         patch.object(writer.rtc_live_checks, "backend"), patch.object(pair.VercelPair, "immutable_ready", side_effect=ready):
        try: writer.run(owner_env | dict(GITHUB_ACTOR=actor), direct=True)
        except RuntimeError: assert actor == "foreign"
    assert calls == ([] if actor == "foreign" else ["compare", "prepare", "recreate", "promote"])
    assert delivery.call_count == int(actor == "plutoless")

# Current main can advance after the coordinator starts its SSH operation and before the mutation.
for op, callback in (("recreate", {"verb":"current-main"}), ("promote", {"verb":"promote", "target":candidate}),
                     ("promote", {"verb":"done", "cleanup":"failed"})):
    gen = "1"*64
    reply = dict(callback, generation=gen)
    process = MagicMock(stdin=io.BytesIO(), stdout=io.BytesIO(json.dumps(reply).encode()+b"\n"))
    output = io.StringIO()
    provider = Mock()
    with patch.object(subprocess, "Popen") as ssh, patch.object(transport, "pinned_ssh"), redirect_stdout(output):
        ssh.return_value.__enter__.return_value = process
        try:
            transport.coordinate(op, gen, prior_web, candidate, provider, user="fixture", host="fixture", port=22,
                                 key=None, known_hosts=None, writer=True, direct_mode="owner-main", revision=(head,tree),
                                 current=Mock(side_effect=RuntimeError("Main advanced")))
        except RuntimeError as error:
            if callback["verb"] == "done":
                assert isinstance(error, transport.CommittedCleanupError)
            else:
                assert str(error) == "Main advanced"
        else: raise AssertionError("Unconfirmed release accepted")
        provider.promote.assert_not_called()
        if callback["verb"] == "done":
            assert f"Release committed: backend {head}, web {head}" in output.getvalue()
