"""Offline fixed SSH protocol and plan sealing using synthetic private observations."""
import base64
import hashlib
import json
import os
from pathlib import Path
import sys
import subprocess
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import rtc_cache_coordinator as coord
import rtc_successor_plan as plans

prior_web = dict(id="dpl_prior", release="a"*40, origin="https://fixture.invalid", project="prj_fixture")
tree = "b"*40
commit = f"tree {tree}\n\nfixture\n"
head = hashlib.sha1(f"commit {len(commit)}\0{commit}".encode()).hexdigest()

with TemporaryDirectory() as tmp:
    root = Path(tmp).resolve()
    ssh = root/"ssh"
    ssh.write_text("#!" + sys.executable + '''
import sys, json, os
from pathlib import Path
assert set(os.environ) <= {"LC_ALL", "PATH", "LC_CTYPE", "__CF_USER_TEXT_ENCODING"}
args=sys.argv[1:]
assert args[-2:]==["deploy@fixture", 'python3 -I "$HOME/.local/lib/bili-watch-party/rtc_cache_host.py"']
assert "StrictHostKeyChecking=yes" in args and "IdentitiesOnly=yes" in args and "ClearAllForwardings=yes" in args
root=Path(sys.argv[0]).parent
assert args[args.index("-i")+1]==str(root/"cache-key") and "UserKnownHostsFile="+str(root/"pins") in args
req=json.loads(input())
assert set(req)=={"operation","generation","release","tree","token"} and req["operation"]=="cache" and req["token"]=="ghp_fixture"
case=(root/"case").read_text()
(root/"observed").write_text(case)
for i in range(3):
    verb="promote" if case=="mutation" else "observe"
    gen="stale" if case=="stale" else req["generation"]
    print(json.dumps(dict(generation=gen,verb=verb)),flush=True)
    answer=json.loads(input())
    assert answer["generation"]==gen and answer["result"]["id"]=="dpl_prior"
if case!="lost": print(json.dumps(dict(generation=gen,verb="done")),flush=True)
''')
    ssh.chmod(0o700)
    records = root/"records"
    records.mkdir(mode=0o700)
    def save(value):
        data = json.dumps(value).encode()
        pin = plans.pair.digest(data)
        (records/pin).write_bytes(data)
        (records/pin).chmod(0o600)
        return pin, base64.b64encode(data).decode()
    def endpoint(case, generation):
        (root/"case").write_text(case)
        (root/"observed").unlink(missing_ok=True)
        program = """
import sys,json
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from rtc_cache_coordinator import place_and_retain
root=Path(sys.argv[2])
web=json.loads(sys.argv[6])
place_and_retain(root,sys.argv[3],sys.argv[4],sys.argv[5],"ghp_fixture",web,lambda:web,
                 user="deploy",host="fixture",port=22,key=root/"cache-key",known_hosts=root/"pins")
"""
        output = root / ("cache-placement-" + generation + ".json")
        completed = subprocess.run([sys.executable,"-B","-c",program,str(Path(coord.__file__).parent),str(root),
                                    generation,head,tree,json.dumps(prior_web)],capture_output=True,
                                   env={"PATH":str(root),"VERCEL_TOKEN":"never-forward"})
        assert (root/"observed").read_text() == case
        if completed.returncode:
            assert not output.exists() and case != "ok", completed.stderr
            raise RuntimeError("Unconfirmed placement")
        assert not completed.stdout and output.stat().st_mode & 0o777 == 0o600
        return output
    for case in ("mutation","stale","lost"):
        try: endpoint(case,"a"*64)
        except RuntimeError: pass
        else: raise AssertionError(case)
    common = dict(sourceSha=head,imageId="sha256:"+"3"*64,manifestSha256="4"*64)
    ref = "ghcr.io/plutoless/bili-watch-party@sha256:"+"5"*64
    build,b64 = save(dict(common,platform="linux/amd64",uid=1000,positive="accepted",wrongDigest="refused",playbackReceipts=True))
    pub,p64 = save(dict(common,imageRef=ref,packageId="17650960"))
    prior = dict(daemon="daemon",project="compose",app=dict(directory="dir",mounts=[],release=prior_web["release"]),
                 caddy=dict(directory="dir",mounts=[]))
    candidate = dict(prior,app=dict(prior["app"],release=head,image=common["imageId"],manifest=common["manifestSha256"],ref=ref))
    cache = dict(operation="cache",release=head,commit=commit,qualified=build,published=pub,web=prior_web,prior=prior,
                 snapshot={"sha256":"6"*64},preview={"id":"7"*64,"identity":"8"*64},serviceIds=["app","caddy"],
                 volumes={"data":"volume-pin"},store="classic")
    generation,_ = save(cache)
    active = records/"active"
    active.write_text(json.dumps(generation))
    active.chmod(0o600)
    placed=endpoint("ok",generation)
    raw=json.dumps(dict(publicationRun=99,head=head,tree=tree,prior=prior_web["id"],build=b64,publication=p64,
                        target={"API_ORIGIN":"https://api.fixture.invalid","WEB_ORIGIN":prior_web["origin"],"VERCEL_PROJECT_ID":prior_web["project"]})).encode()
    stage=dict(head=head,tree=tree,prior=prior_web["id"],candidate="dpl_new",approvalSha256=plans.pair.digest(raw),publicationRun=99)
    stage.update(apiOrigin="https://api.fixture.invalid",webHashes={k:"a"*64 for k in
                 ("index.html","xgplayer.js","assets/entry-fixture.js","assets/room-rtc-fixture.js")})
    staged_web=dict(prior_web,id="dpl_new",release=head)
    web=Mock()
    web.observe.return_value=prior_web
    def render(nonce,intent):
        host=Mock(intent=intent)
        host.observe.return_value=prior
        host.placement_store.return_value="classic"
        return host,candidate,{"sha256":"9"*64,"nonce":nonce}
    def ready(deployment):
        return staged_web if deployment=="dpl_new" else prior_web
    with patch.object(plans,"verify_prior"):
        def seal(receipt=stage, binding=raw, pin=plans.pair.digest(placed.read_bytes())):
            return plans.seal(root,records,placed,receipt,binding,web,ready,render,placement_sha256=pin,exclusive_writers=True)
        try: seal(pin=plans.pair.digest(placed.read_bytes()+b" "))
        except RuntimeError as error: assert str(error) == "Placement receipt changed"
        else: raise AssertionError("Different placement bytes accepted")
        first, data=seal()
        assert first == plans.pair.digest(data) and first != seal()[0]
        installed = root / "pair-approvals"
        installed.mkdir(mode=0o700)
        plans.install(installed, records, first, data)
        plans.install(installed, records, first, data)
        assert (installed / first).read_bytes() == data
        assert set(p.name for p in installed.iterdir()) == {first,build,pub}
        try: plans.install(installed, records, first, data + b" ")
        except RuntimeError: pass
        else: raise AssertionError("Changed plan installed")
        plan=json.loads(data)
        assert plan["candidateSnapshot"]["nonce"] == plan["recoveryIntent"]["nonce"] and plan["placement"]==json.loads(placed.read_bytes())
        for bad in (dict(stage,prior="dpl_foreign"),dict(stage,publicationRun=98),dict(stage,tree=head)):
            try: seal(bad)
            except RuntimeError: pass
            else: raise AssertionError("Mismatched staging evidence")
        forged=json.loads(raw)
        forged["build"]=p64
        alternate=json.dumps(forged).encode()
        try: seal(dict(stage,approvalSha256=plans.pair.digest(alternate)),alternate)
        except RuntimeError: pass
        else: raise AssertionError("Publication bytes changed")
print("Fixed cache SSH protocol and synthetic generation sealing passed")
