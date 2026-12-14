"""Upper bound on extracted layer bytes, from the exact image saved by the publisher."""
import gzip
import io
import sys
import tarfile


total = 0
with tarfile.open(fileobj=sys.stdin.buffer, mode="r|*") as archive:
    for entry in archive:
        if not entry.isfile():
            continue
        with io.BufferedReader(archive.extractfile(entry)) as stream:
            magic = stream.peek(4)[:4]
            if magic == b"\x28\xb5\x2f\xfd":
                raise SystemExit("Unsupported zstd layer in size receipt")
            if magic[:2] == b"\x1f\x8b":
                with gzip.GzipFile(fileobj=stream) as layer:
                    while chunk := layer.read(1024 * 1024):
                        total += len(chunk)
            else:
                total += entry.size
if total <= 0:
    raise SystemExit("Empty image archive")
print(total)
