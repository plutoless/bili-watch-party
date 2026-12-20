// Each response has its own counter. Room polls read the same recent window for both seats.
export function downloadProgress(kind, totalBytes) {
  const started = performance.now();
  const windowMs = 4000;
  const samples = [];
  let receivedBytes = 0;
  function trim(now) {
    while (samples.length && samples[0].at <= now - windowMs) samples.shift();
  }
  return {
    add(bytes) {
      const now = performance.now();
      trim(now);
      // Coalesce chunks into at most 16 small buckets, independent of the transfer size.
      if (!samples.length || now - samples.at(-1).at >= 250) samples.push({ at: now, bytes: 0 });
      samples.at(-1).bytes += bytes;
      receivedBytes += bytes;
    },
    read() {
      const now = performance.now();
      trim(now);
      const elapsed = Math.min(windowMs, now - started);
      const recent = samples.reduce((sum, sample) => sum + sample.bytes, 0);
      const bytesPerSecond = elapsed >= 500 ? Math.round(recent * 1000 / elapsed) : undefined;
      return { kind, receivedBytes, totalBytes, bytesPerSecond };
    },
  };
}
