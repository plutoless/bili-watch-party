"""Read-only public HTTPS acceptance while the candidate generation is still recoverable."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from rtc_pair_recovery import require


def fetch(url, origin=None):
    with TemporaryDirectory() as tmp:
        headers, body = Path(tmp)/"headers", Path(tmp)/"body"
        args = ["curl","--disable","--silent","--proto","=https","--max-time","20","-D",str(headers),
                "-o",str(body),"-w","%{http_code}"]
        if origin:
            args.extend(["-H","Origin: " + origin])
        status = subprocess.check_output([*args,url], text=True, stderr=subprocess.DEVNULL)
        return int(status), headers.read_bytes().lower().splitlines(), body.read_bytes()


def backend(api, target):
    site = urlsplit(api)
    require(site.scheme == "https" and site.netloc == site.hostname and not site.path and not site.query and
            not site.fragment and re.fullmatch(r"[a-z0-9.-]+",site.netloc), "Invalid API origin")
    origin = target["origin"]
    status, headers, body = fetch(api + "/api/release",origin)
    require(status == 200 and json.loads(body)["sha"] == target["release"] and
            ("access-control-allow-origin: " + origin).encode() in headers and
            b"access-control-allow-credentials: true" in headers, "Backend HTTPS acceptance failed")
    require(fetch(api + "/api/session",origin)[0] == 401, "Anonymous session was accepted")


def validate_hashes(assets):
    require(len(assets) == 4 and all(sum(bool(re.fullmatch(pattern,key)) for key in assets) == 1 for pattern in
            (r"index\.html",r"xgplayer\.js",r"assets/entry-[A-Za-z0-9_-]+\.js",r"assets/room-rtc-[A-Za-z0-9_-]+\.js"))
            and all(re.fullmatch("[0-9a-f]{64}", val) for val in assets.values()), "Invalid staged web receipts")


def accepted(api, target, checks):
    require(checks["apiOrigin"] == api, "Unapproved API origin")
    assets = checks["webHashes"]
    validate_hashes(assets)
    dummy = "00000000-0000-4000-8000-000000000000"
    paths = dict(assets)
    for key in ("","pair","rooms/"+dummy,"invite/"+dummy):
        paths[key] = assets["index.html"]
    for key, digest in paths.items():
        status, _, body = fetch(target["origin"]+"/"+key+"?release="+target["release"])
        require(status == 200 and hashlib.sha256(body).hexdigest() == digest, "Live web bytes changed")
    backend(api,target)
