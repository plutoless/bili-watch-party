"""Upper bound on extracted layer bytes, from the exact image saved by the publisher."""
import gzip
import io
import json
import re
import sys
import tarfile


total = 0
config = None
with tarfile.open(fileobj=sys.stdin.buffer, mode="r|*") as archive:
    for entry in archive:
        if not entry.isfile():
            continue
        with io.BufferedReader(archive.extractfile(entry)) as stream:
            if entry.name == "manifest.json":
                manifest, = json.load(stream)
                match = re.fullmatch(r"(?:blobs/sha256/([0-9a-f]{64})|([0-9a-f]{64})\.json)", manifest["Config"])
                if not match or not manifest["Layers"]:
                    raise SystemExit("Unknown saved image config")
                config = "sha256:" + (match[1] or match[2])
                total += entry.size
                continue
            magic = stream.peek(4)[:4]
            if magic == b"\x28\xb5\x2f\xfd":
                raise SystemExit("Unsupported zstd layer in size receipt")
            if magic[:2] == b"\x1f\x8b":
                with gzip.GzipFile(fileobj=stream) as layer:
                    while chunk := layer.read(1024 * 1024):
                        total += len(chunk)
            else:
                total += entry.size
if total <= 0 or not config:
    raise SystemExit("Empty image archive")
print(total, config)
