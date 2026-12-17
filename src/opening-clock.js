export const openingWindowMs = 10_000;

export function verifiedOpeningClock(read) {
  let domain;
  function sample() {
    const reading = read();
    if (!/^linux-boottime:[a-f0-9-]+:time:\[\d+\]$/.test(reading?.domain) ||
        (domain !== undefined && reading.domain !== domain) ||
        typeof reading.ns !== 'bigint' || reading.ns < 0n) {
      throw new Error('No verified Linux opening clock domain');
    }
    domain ??= reading.domain;
    return reading;
  }
  function clockNow() {
    const ms = Number(sample().ns / 1_000_000n);
    if (!Number.isSafeInteger(ms)) throw new Error('Invalid opening clock');
    return ms;
  }
  clockNow();
  clockNow();
  return { sample, clockNow, domain };
}
