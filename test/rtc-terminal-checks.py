"""Offline checks for exact placement custody and the recoverable promotion boundary."""
import hashlib
import json
import os
from pathlib import Path
import sys
import time
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"scripts"))
import rtc_cache_dispatch as cache
import rtc_live_checks as live
import rtc_pair_recovery as pair
from rtc_seal_coordinator import SealReadback

head,tree,generation="1"*40,"2"*40,"3"*64
api,origin="https://api.fixture.invalid:9443","https://web.fixture.invalid"
prior=dict(id="dpl_prior",origin=origin,project="prj_fixture",release="0"*40)
candidate=dict(prior,id="dpl_new",release=head)
checks=dict(apiOrigin=api,webHashes={name:hashlib.sha256(name.encode()).hexdigest() for name in
                                    ("index.html","xgplayer.js","assets/entry-new.js","assets/room-rtc-new.js")})
for invalid in ("http://api.example", "https://u@api.example", "https://api.example/",
                "https://api.example?", "https://api.example#", "https://api.example:65536",
                "https://api.example:0", "https://api.example:abc", "https://api.example:",
                "https://api.example:09443", "https://api.example:443", "https://bad..example",
                "https://-bad.example", "https://127.1", "https://0x7f.1", "https://api.example\n"):
    with patch.object(live, "fetch") as request:
        try: live.backend(invalid, candidate)
        except RuntimeError: pass
        else: raise AssertionError("Accepted invalid origin")
        request.assert_not_called()
for valid in ("https://api.example", "https://api.example.", "https://api.example.:9443", "https://127.0.0.1:9443"):
    live.validate_api_origin(valid)
for case in ("good","asset","deep-link","revision","cors","session"):
    def fetch(url,request_origin=None):
        if url.startswith(api):
            assert request_origin==origin
            if url.endswith("/api/session"):
                return (200 if case=="session" else 401),[],b""
            headers=[("access-control-allow-origin: "+origin).encode(),b"access-control-allow-credentials: true"]
            return 200,([] if case=="cors" else headers),json.dumps({"sha":"bad" if case=="revision" else head}).encode()
        path=url.split("?")[0].removeprefix(origin+"/")
        if case=="deep-link" and path.startswith("rooms/"): return 404,[],b""
        body=path if path in checks["webHashes"] else "index.html"
        return 200,[],(b"wrong" if case=="asset" and path=="xgplayer.js" else body.encode())
    with TemporaryDirectory() as tmp, patch.object(live,"fetch",side_effect=fetch):
        root=Path(tmp)
        host,web=Mock(),Mock()
        serving=[{"image":"candidate"}]
        host.observe.side_effect=lambda **kwargs:serving[0]
        host.restore.side_effect=lambda target,snapshot:serving.__setitem__(0,target)
        alias=[prior]
        web.observe.side_effect=lambda:alias[0]
        web.promote.side_effect=lambda target:alias.__setitem__(0,target)
        record=dict(generation=generation,phase="recreated",snapshot={},prior=dict(host={"image":"old"},web=prior),
                    candidate=dict(host=host.observe(),web=candidate))
        pair.durable(root/"rtc-pair.json",record)
        def verify():
            assert pair.read(root/"rtc-pair.json")["phase"]=="promoting"
            live.accepted(api,candidate,checks)
        with patch.object(pair,"recover_locked",wraps=pair.recover_locked) as recovery:
            try: pair.transition(root,generation,host,web,recovery=False,acceptance=verify)
            except RuntimeError: assert case!="good"
            else: assert case=="good"
            assert recovery.call_count == int(case!="good")
            assert pair.read(root/"rtc-pair.json")["phase"]==("committed" if case=="good" else "restored")
            assert alias[0]==(candidate if case=="good" else prior)
            assert serving[0]==record["candidate" if case=="good" else "prior"]["host"]

approval=dict(head=head,tree=tree,dispatchNumber=7,reader="fixture",recipient="age1"+"q"*58,candidate=candidate,prior=prior,generation=generation)
exact=(json.dumps(dict(tree=tree,generation=generation,release=head,web=prior),indent=2)+"\n").encode()
for case in ("good","publisher","unapproved-publisher","wrong-publisher","missing-reader","wrong-tree","rerun","absent-candidate","missing-bypass","redirect","missing-receipt"):
    with TemporaryDirectory() as tmp:
        env=dict(RUNNER_TEMP=tmp,GITHUB_SHA=head,REVIEWED_SUCCESSOR=head,GITHUB_RUN_ATTEMPT="1",
                 GITHUB_RUN_ID="81", GITHUB_RUN_NUMBER="7", VERCEL_PROJECT_ID=prior["project"], VERCEL_ORG_ID="team_fixture", WEB_ORIGIN=origin, VERCEL_TOKEN="fixture", VERCEL_AUTOMATION_BYPASS_SECRET="fixture",GHCR_PULL_USERNAME="fixture",CACHE_CREDENTIAL="reader",CACHE_TOKEN="fake",RTC_SUCCESSOR_CACHE_KEY="fake",
                 CACHE_APPROVAL=json.dumps(approval))
        if case=="rerun": env["GITHUB_RUN_ATTEMPT"]="2"
        if case=="missing-reader": env["CACHE_TOKEN"]=""
        if case in ("publisher","unapproved-publisher","wrong-publisher"):
            env["CACHE_CREDENTIAL"]="publisher"
            if case!="unapproved-publisher":
                env["CACHE_APPROVAL"]=json.dumps(dict(approval, credential="publisher",
                    reader="fixture" if case=="wrong-publisher" else "plutoless"))
        success = case in ("good","publisher")
        if case=="absent-candidate": env["CACHE_APPROVAL"]=json.dumps({k:v for k,v in approval.items() if k!="candidate"})
        if case=="missing-bypass": env["VERCEL_AUTOMATION_BYPASS_SECRET"]=""
        sealed=[]
        def place():
            if case!="missing-receipt":
                (Path(os.environ["CACHE_RECEIPT_DIRECTORY"])/("cache-placement-"+generation+".json")).write_bytes(exact)
        def encrypt(tools,cmd,args,data):
            sealed.append(data)
            return b"age-encryption.org/v1\nsynthetic"
        web = Mock(team="team_fixture")
        web.observe.return_value = prior
        web.immutable_ready.side_effect = lambda deployment, *args, **kw: dict(url="https://"+deployment.replace("_","-")+".vercel.app/", descriptor=candidate if deployment == candidate["id"] else prior)
        if case=="redirect": web.immutable_ready.side_effect=RuntimeError("Immutable marker response unavailable")
        with patch.object(cache.cache,"VercelPair",return_value=web), patch.dict(os.environ,env,clear=True),patch.object(cache.subprocess,"check_output",return_value="bad" if case=="wrong-tree" else tree), \
             patch.object(cache.trust,"install_age"),patch.object(cache.trust,"age_call",side_effect=encrypt),patch.object(cache.cache,"main",side_effect=place) as operation:
            try: cache.dispatch()
            except (ValueError,FileNotFoundError,KeyError,RuntimeError): assert not success
            else: assert success
            assert operation.call_count==int(success or case=="missing-receipt")
            assert (Path(tmp)/"rtc-cache-placement.age").exists()==success
            if success:
                evidence = json.loads(sealed[-1])
                assert evidence["cacheRun"] == 81 and evidence["web"] == prior and len(evidence["ready"]) == 2
print("Private cache dispatch and precommit release checks passed synthetic success and refusal cases")

with TemporaryDirectory() as tmp:
    exact = json.dumps(evidence).encode()
    directory=Path(tmp).resolve()
    (directory/"identity").touch(mode=0o600)
    with patch.object(cache.trust,"verified_ciphertext",return_value=b"age-encryption.org/v1\nfixture") as verify, \
         patch.object(cache.trust,"age_call",return_value=exact):
        cache.retrieve(directory,head,tree,generation,81)
        assert verify.call_args.kwargs["current_main"] is False
        assert verify.call_args.kwargs["workflow_id"]==427756214
        assert (directory/("cache-placement-"+generation+".json")).read_bytes()==exact
        try: cache.retrieve(directory,head,"0"*40,generation,81)
        except ValueError: pass
        else: raise AssertionError("Accepted foreign receipt")

    cli = directory / "cli" / "dist" / "vc.js"
    cli.parent.mkdir(parents=True)
    cli.touch()
    (cli.parent.parent / "package.json").write_text(json.dumps(dict(name="vercel", version="66.6.0", bin={"vercel":"dist/vc.js"})))
    plan = dict(prior=prior, candidate=candidate, team=evidence["team"], generation=generation,
                cacheRun=81, tree=tree, placementSha256=pair.digest(exact))
    for case in ("good", "expired", "future", "wrong-run", "wrong-digest", "wrong-generation", "wrong-url"):
        settings = dict(plan)
        if case == "wrong-run": settings["cacheRun"] += 1
        if case == "wrong-digest": settings["placementSha256"] = "0"*64
        if case == "wrong-generation": settings["generation"] = "0"*64
        now = evidence["observed"] + {"expired":3600, "future":-1}.get(case, 1)
        with patch("rtc_seal_coordinator.time.time", return_value=now):
            try:
                reader = SealReadback(settings, directory, cli)
                with patch("rtc_seal_coordinator.subprocess.run") as command:
                    command.return_value.stdout = b"{}"
                    reader.request("/v13/deployments/" + candidate["id"])
                    argv = command.call_args.args[0]
                    assert argv == [str(cli), "api", "-X", "GET", "--raw", "/v13/deployments/dpl_new?teamId=team_fixture"]
                    assert set(command.call_args.kwargs["env"]) == {"HOME","PATH","CI","VERCEL_TELEMETRY_DISABLED"}
                with patch.object(reader, "immutable_url", return_value=evidence["ready"][0]["url"] if case!="wrong-url" else "https://other.vercel.app/"):
                    assert reader.immutable_ready(candidate["id"]) == candidate
                try: reader.promote(candidate)
                except RuntimeError: pass
                else: raise AssertionError("Seal allowed promotion")
            except (RuntimeError, FileNotFoundError): assert case != "good"
            else: assert case == "good"
