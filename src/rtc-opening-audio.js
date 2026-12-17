import { spawnSync } from 'node:child_process';
import { openingWindowMs } from './opening-clock.js';
import { openingDescriptorIdentity, openingSourceIdentity } from './opening-native.js';

const openingBlocks = 8;
const samplesPerBlock = 480;
const blockInfo = /^\[Parsed_ashowinfo_4 @ 0x[0-9a-f]+\] \[info\] n:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\S+.*\s+fmt:s16\s+channels:1\s+chlayout:mono\s+rate:48000\s+nb_samples:(\d+)(?:\s|$)/;
const diagnostic = /^\s*(?:\[[^\]]+\]\s*)*\[(?:warning|error|fatal|panic)\]/;
const muxTimestamp = /^\[s16le @ 0x[0-9a-f]+\] \[(?:warning|error)\] Application provided invalid, non monotonically increasing dts to muxer in stream 0: (-?\d+) >= (-?\d+)$/;

// Use the decoded-FD publisher's zero-origin decoder and sample clock. Bound
// by sample count before logging, so filter drain cannot log unsubmitted PCM.
export function inspectOpeningAudio(input, decoder) {
  const sameSource = () => openingDescriptorIdentity(input.sourceFd) === input.sourceIdentity &&
    openingSourceIdentity(input.mediaPath) === input.sourceIdentity;
  if (!input.sourceIdentity || !sameSource()) return;
  const result = spawnSync(decoder, [
    '-nostdin', '-hide_banner', '-nostats', '-loglevel', 'repeat+level+info',
    '-threads', '1', '-filter_threads', '1', '-copyts', '-protocol_whitelist', 'file', '-noautorotate',
    '-f', 'mov', '-enable_drefs', '0', '-probesize', '262144', '-analyzeduration', '1000000', '-i', '/proc/self/fd/3',
    '-vn', '-sn', '-dn', '-map', '0:a:0',
    '-af', 'aresample=48000:osf=s16:ochl=mono,asetnsamples=n=480:p=0,asettb=1/48000,' +
      'atrim=end_sample=' + openingBlocks * samplesPerBlock + ',ashowinfo',
    '-frames:a', String(openingBlocks), '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1',
  ], {
    stdio: ['ignore', 'pipe', 'pipe', input.sourceFd], env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    timeout: openingWindowMs, killSignal: 'SIGKILL', maxBuffer: 65_536,
  });
  if (result.error || result.status !== 0 || !sameSource()) return;

  const lines = result.stderr.toString('utf8').split('\n');
  const observed = lines.filter(line => line.startsWith('[Parsed_ashowinfo_'));
  if (observed.length > openingBlocks || observed.length < 2) return;

  let overlap, totalSamples = 0, expected = 0, previous;
  for (const [index, line] of observed.entries()) {
    const match = blockInfo.exec(line);
    if (!match) return;
    const [ordinal, pts, count] = match.slice(1).map(Number);
    const full = count === samplesPerBlock;
    if (ordinal !== index || !Number.isSafeInteger(pts) || pts < 0 ||
        !full && (index !== observed.length - 1 || count <= 0 || count > samplesPerBlock)) return;
    if (pts !== expected) {
      if (overlap || !full || pts > expected) return;
      overlap = { previous, pts };
    }
    totalSamples += count;
    previous = pts;
    expected = pts + count;
  }
  if (result.stdout.length !== totalSamples * 2) return;
  // Only the raw muxer's corroborating timestamp diagnostic is expected here.
  const diagnostics = lines.filter(line => diagnostic.test(line));
  if (diagnostics.length > 1) return;
  for (const line of diagnostics) {
    const timestamp = muxTimestamp.exec(line);
    if (!overlap || !timestamp || Number(timestamp[1]) !== overlap.previous || Number(timestamp[2]) !== overlap.pts) return;
  }
  return overlap ? 'overlap' : 'continuous';
}
