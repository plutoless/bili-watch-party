"""Offline responses for the fixed package and distribution GET sequence."""
import hashlib
import json
from pathlib import Path
import runpy
from unittest.mock import patch

lookup = runpy.run_path(str(Path(__file__).resolve().parents[1]/"scripts/lookup-rtc-run8.py"))["lookup"]
g = lookup.__globals__
repo = g["REPO"]
control = g["CONTROL"]
target = g["FAILED"]
data = json.dumps(dict(schemaVersion=2, mediaType=g["MEDIA"][0], config={"digest":"sha256:"+"4"*64},
                       layers=[{"digest":"sha256:"+"5"*64}])).encode()
digest = "sha256:"+hashlib.sha256(data).hexdigest()
target_data = data.replace(b"4"*64, b"6"*64)
target_digest = "sha256:"+hashlib.sha256(target_data).hexdigest()
pin = hashlib.sha256(("ghcr.io/"+repo+"@"+digest).encode()).hexdigest()

for case in ("present", "absent", "denied", "wrong-control", "bare-404", "bad-digest"):
    calls = []
    def get(host, path, auth, accept):
        calls.append(path)
        if host == "api.github.com":
            assert path == "/user/packages/container/bili-watch-party" and auth == "Bearer test"
            return 200,None,json.dumps(dict(id=17650960,name="bili-watch-party",package_type="container",
                visibility="private",owner=dict(login="plutoless",type="User"))).encode()
        assert host == "ghcr.io"
        if path.startswith("/token?"):
            assert path.endswith("scope=repository:"+repo+":pull") and auth.startswith("Basic ")
            return 200,None,b'{"token":"testpull"}'
        assert auth == "Bearer testpull"
        ref = path.removeprefix("/v2/"+repo+"/manifests/")
        assert ref in (target,control,target_digest)
        if ref == target:
            if case == "absent": return 404,None,b'{"errors":[{"code":"MANIFEST_UNKNOWN"}]}'
            if case == "bare-404": return 404,None,b'{"errors":[]}'
            if case == "denied": return 403,None,b'{}'
        if ref == target_digest and case == "bad-digest": return 200,"wrong",target_data
        if ref != control: return 200,target_digest,target_data
        return 200,digest,data

    with patch.dict(g,CONTROL_PIN="0"*64 if case=="wrong-control" else pin):
        try: result = lookup("test",get)
        except g["Unconfirmed"]: assert case in ("denied","wrong-control","bare-404","bad-digest"),case
        else:
            assert (case,result) in (("present","present "+target_digest),("absent","confirmed absent"))
            assert calls[-1].endswith("/"+control)
        if case=="wrong-control": assert not any(p.endswith("/"+target) for p in calls)
print("Six synthetic reconciliation cases passed")
