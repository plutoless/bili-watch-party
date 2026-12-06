#!/usr/bin/env python3
"""Acquire the sealed public Agora inputs into a fresh private build directory."""
import hashlib
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
from zipfile import ZipFile

ARCHIVES = (
    ("native.zip",
     "https://download.agora.io/sdk/release/agora_rtc_sdk.v4.4.32.179_28561_SERVER_20260910_1922_ubuntu14_04_5_1290937_external-20260824_1848-3a.zip",
     "e26fa4ac7d2934dec05fcb806a5b963b800f88bfcc602a421588abe6157b0c56"),
    ("module.zip",
     "https://proxy.golang.org/github.com/%21agora%21i%21o-%21extensions/%21agora-%21golang-%21server-%21s%21d%21k/v2/@v/v2.4.20.zip",
     "1bc89a96b740b63f7ba234f3e488508755e97dbf152ca733e365fb772c385464"),
)
MODULE_PREFIX = "github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/v2@v2.4.20/"
LEDGER = Path(__file__).resolve().with_name("AGORA-INPUT-SHA256SUMS")

def verify(data, expected, name):
    observed = hashlib.sha256(data).hexdigest()
    if observed != expected:
        raise SystemExit(f"{name}: SHA-256 mismatch ({observed})")

def acquire(destination):
    records = [line.split("  ", 1) for line in LEDGER.read_text().splitlines()]
    if len(records) != 156 or len({name for _, name in records}) != len(records):
        raise SystemExit("Unexpected SDK ledger")
    os.umask(0o077)
    if destination.name != "sdk" or destination.exists() or destination.is_symlink():
        raise SystemExit("Use a new input/sdk destination")
    with tempfile.TemporaryDirectory(prefix=".agora-download-", dir=destination.parent) as downloads:
        work = Path(downloads)
        for archive, url, checksum in ARCHIVES:
            local = work/archive
            subprocess.run(["curl", "-q", "--fail", "--silent", "--show-error", "--location",
                            "--proto", "=https", "--proto-redir", "=https", "--max-time", "120",
                            "--output", str(local), url], check=True)
            verify(local.read_bytes(), checksum, archive)
        staged = work/"sdk"
        staged.mkdir(mode=0o700)
        with ZipFile(work/"native.zip") as native, ZipFile(work/"module.zip") as module:
            for checksum, name in records:
                path = Path(name)
                if not name.startswith("sdk/") or ".." in path.parts or str(path) != name:
                    raise SystemExit("Invalid SDK ledger path")
                relative = name.removeprefix("sdk/")
                archive, member = ((native, relative) if relative.startswith("agora_sdk/")
                                   else (module, MODULE_PREFIX + relative))
                info = archive.getinfo(member)
                if info.is_dir() or stat.S_IFMT(info.external_attr >> 16) not in (0, stat.S_IFREG):
                    raise SystemExit(f"Non-regular SDK member: {relative}")
                data = archive.read(info)
                verify(data, checksum, relative)
                output = staged/relative
                output.parent.mkdir(parents=True, exist_ok=True)
                with output.open("xb") as file:
                    file.write(data)
        staged.rename(destination)
    print("Verified Agora Linux x86-64 4.4.32.179 build 28561 and Go wrapper v2.4.20, all 156 pinned inputs.")

if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: acquire-agora.py /private/build-input/sdk")
    acquire(Path(sys.argv[1]))
