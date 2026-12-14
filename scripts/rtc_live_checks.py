"""Read-only public HTTPS acceptance while the candidate generation is still recoverable."""
import hashlib
from ipaddress import IPv4Address
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory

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


def validate_api_origin(api):
    label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    match = re.fullmatch(rf"https://({label}(?:\.{label})*\.?)(?::([1-9][0-9]{{0,4}}))?", api)
    require(match and len(match[1].rstrip(".")) <= 253, "Invalid API origin")
    # WHATWG normalizes numeric host spellings; release.sh accepts only the canonical origin.
    host = match[1]
    if re.fullmatch(r"(?:[0-9]+|0x[0-9a-f]*)", host.rstrip(".").split(".")[-1]):
        try:
            canonical = str(IPv4Address(host))
        except ValueError:
            canonical = None
        require(host == canonical, "Invalid API origin")
    port = match[2]
    require(port is None or (int(port) <= 65535 and port != "443"), "Invalid API origin")


def backend(api, target):
    validate_api_origin(api)
    origin = target["origin"]
    status, headers, body = fetch(api + "/api/release",origin)
    require(status == 200 and json.loads(body)["sha"] == target["release"] and
            ("access-control-allow-origin: " + origin).encode() in headers and
            b"access-control-allow-credentials: true" in headers, "Backend HTTPS acceptance failed")
    require(fetch(api + "/api/session",origin)[0] == 401, "Anonymous session was accepted")


def validate_hashes(assets):
    # Existing approved receipts still identify the predecessor by its player asset.
    stylesheet_or_player = r"xgplayer\.js" if "xgplayer.js" in assets else r"style\.css"
    require(len(assets) == 4 and all(sum(bool(re.fullmatch(pattern,key)) for key in assets) == 1 for pattern in
            (r"index\.html",stylesheet_or_player,r"assets/entry-[A-Za-z0-9_-]+\.js",r"assets/room-rtc-[A-Za-z0-9_-]+\.js"))
            and all(re.fullmatch("[0-9a-f]{64}", val) for val in assets.values()), "Invalid staged web receipts")


def accepted(api, target, checks):
    require(checks["apiOrigin"] == api, "Unapproved API origin")
    assets = checks["webHashes"]
    validate_hashes(assets)
    dummy = "00000000-0000-4000-8000-000000000000"
    paths = dict(assets)
    routes = ["", "pair", "rooms/"+dummy]
    if "xgplayer.js" in assets:
        routes.append("invite/"+dummy)
    for key in routes:
        paths[key] = assets["index.html"]
    for key, digest in paths.items():
        status, _, body = fetch(target["origin"]+"/"+key+"?release="+target["release"])
        require(status == 200 and hashlib.sha256(body).hexdigest() == digest, "Live web bytes changed")
    backend(api,target)
