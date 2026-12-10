"""One owner-protected, read-only reconciliation of the ambiguous publication."""
import base64
import hashlib
import http.client
import json
import os
import re
import sys

REPO = "plutoless/bili-watch-party"
CONTROL = "sha-a4852f5052abdd5c6c7631dd35332ac8a8f09da7-48477984407-1"
FAILED = "sha-a0157962582ab45d4009ccdfcd364fc7a4d82fdf-48494921086-1"
# SHA-256 of imageRef in the authenticated run 7 publication receipt line.
CONTROL_PIN = "19ae5d48a595a0964bb20aed3aa623652ea89c63e3252be1bba32816c1b9788d"
MEDIA = ("application/vnd.docker.distribution.manifest.v2+json", "application/vnd.oci.image.manifest.v1+json")


class Unconfirmed(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Unconfirmed(reason)


def get(host, path, auth, accept):
    conn = http.client.HTTPSConnection(host, timeout=15)
    try:
        conn.request("GET", path, headers={"Authorization": auth, "Accept": accept, "User-Agent": "rtc-run8-readback"})
        r = conn.getresponse()
        body = r.read(262145)
        require(len(body) <= 262144, "oversized response")
        require(r.status not in (401, 403), "access denied")
        return r.status, r.getheader("Docker-Content-Digest"), body
    finally:
        conn.close()


def lookup(token, request=get):
    status, _, body = request("api.github.com", "/user/packages/container/bili-watch-party", "Bearer "+token,
                              "application/vnd.github+json")
    require(status == 200, "package lookup unavailable")
    p = json.loads(body)
    require(p["id"] == 17650960 and p["name"] == "bili-watch-party" and p["package_type"] == "container" and
            p["visibility"] == "private" and p.get("repository") is None and p["owner"]["login"] == "plutoless"
            and p["owner"]["type"] == "User", "package identity changed")
    auth = base64.b64encode(("plutoless:"+token).encode()).decode()
    status, _, body = request("ghcr.io", "/token?service=ghcr.io&scope=repository:"+REPO+":pull",
                              "Basic "+auth, "application/json")
    require(status == 200, "pull authorization unavailable")
    bearer = json.loads(body)["token"]
    require(isinstance(bearer, str) and re.fullmatch(r"[A-Za-z0-9._~+/=-]+", bearer), "invalid pull authorization")

    def manifest(ref, allow_absent=False):
        status, digest, data = request("ghcr.io", "/v2/"+REPO+"/manifests/"+ref, "Bearer "+bearer, ", ".join(MEDIA))
        if status == 404 and allow_absent:
            errors = json.loads(data)["errors"]
            require(isinstance(errors,list) and len(errors)==1 and errors[0]["code"] == "MANIFEST_UNKNOWN",
                    "ambiguous registry absence")
            return None
        require(status == 200, "manifest lookup unavailable")
        m = json.loads(data)
        require(digest == "sha256:"+hashlib.sha256(data).hexdigest() and m["schemaVersion"] == 2 and
                m["mediaType"] in MEDIA and re.fullmatch("sha256:[0-9a-f]{64}",m["config"]["digest"]) and
                isinstance(m["layers"],list) and m["layers"], "invalid manifest identity")
        return digest

    def control():
        digest = manifest(CONTROL)
        ref = "ghcr.io/"+REPO+"@"+digest
        require(hashlib.sha256(ref.encode()).hexdigest()==CONTROL_PIN, "positive control mismatch")

    control()
    digest = manifest(FAILED, allow_absent=True)
    if digest:
        require(manifest(digest)==digest, "immutable readback mismatch")
    control()
    return "present "+digest if digest else "confirmed absent"


if __name__ == "__main__":
    try:
        print(lookup(os.environ.pop("GHCR_PUBLISH_TOKEN")))
    except Unconfirmed as error:
        sys.exit("unknown: "+str(error))
    except Exception:
        sys.exit("unknown: invalid or unavailable response")
