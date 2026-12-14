"""Free-byte checks on the release and local image-store filesystems."""
from pathlib import Path
import shutil
import sys


GIB = 1024**3
# RTC publications predating size receipts fit in this unpacked budget.
RTC_UNPACKED = 4 * GIB


def measure(deployment, store, unpacked, compressed, *, before):
    paths = {Path(deployment), Path(store), Path("/")}
    if Path("/var/lib/containerd").exists():
        paths.add(Path("/var/lib/containerd"))
    required = (unpacked + compressed if before else 0) + GIB  # Caddy, layer metadata and operating reserve
    for path in sorted(paths):
        if not path.is_absolute() or not path.is_dir():
            raise ValueError("Unknown deployment or image-store filesystem")
        available = shutil.disk_usage(path).free
        print(f"Image placement {'before' if before else 'after'}: available={available} required={required}", file=sys.stderr)
        if available < required:
            raise RuntimeError("Insufficient image placement headroom")


if __name__ == "__main__":
    phase, directory, store, size, *wire = sys.argv[1:]
    unpacked = int(size) if size != "rtc" else RTC_UNPACKED
    if phase not in ("before", "after") or unpacked < 0:
        raise SystemExit("Invalid placement measurement")
    compressed = int(wire[0]) if wire else unpacked
    measure(directory, store, unpacked, compressed, before=phase == "before")
