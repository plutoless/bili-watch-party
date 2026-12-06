import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { accountPredecessor, parseFD6, verifyNative } from './plan/protocol.mjs';

const release = { id: 3, generation: 1, incarnation: 'native-mock', permitId: 'permit-mock' };
const seek = { id: 4 };
const frames = [
  { track: 'V', pts: 0, aux: 0 },
  { track: 'A', pts: 0, aux: 0 },
  { track: 'A', pts: 10_000, aux: 480 },
  { track: 'V', pts: 33_367, aux: 33_367 },
  { track: 'A', pts: 1_200_000, aux: 57_600 },
];
const closure = { kind: 'proof-predecessor-closed', ...release, cursorId: 3, seekId: 4, atNs: '11',
  retainedOrdinal: 3, ...frames[2] };
const input = {
  cutovers: [closure], frames, replacement: [frames[4]], observed: new Set(frames.slice(0, 2)), dispositions: new Set(frames.slice(0, 2)),
  release, seek, ackAt: 11n,
};
const observed = accountPredecessor(input);
assert.deepEqual(observed.replaced, frames.slice(2));
assert.deepEqual(observed.skipped, frames.slice(2, 4));
assert.throws(() => accountPredecessor({ ...input, cutovers: [] }), /closure/);
assert.throws(() => accountPredecessor({ ...input, cutovers: [closure, closure] }), /closure/);
assert.throws(() => accountPredecessor({ ...input, cutovers: [{ ...closure, cursorId: 4 }] }), /scope mismatch/);
assert.throws(() => accountPredecessor({ ...input, cutovers: [{ ...closure, atNs: '12' }] }), /scope mismatch/);
assert.throws(() => accountPredecessor({ ...input, dispositions: new Set([frames[0]]) }), /Incomplete/);
assert.throws(() => accountPredecessor({ ...input, dispositions: new Set([frames[0], frames[2]]) }), /gap/);
assert.throws(() => accountPredecessor({ ...input, replacement: frames }), /No forward bypass/);
assert.deepEqual(parseFD6('{"id":4,"event":"controlled"}'), { id: 4, event: 'controlled' });
assert.throws(() => parseFD6('{"id":4}\n{"id":5}'), SyntaxError);


// Run the real verifier through one whole synthetic witness, then add a
// queue-only row on the exact retained boundary without inventing a return.
const domain = 'synthetic-clock';
const scope = { ...release, domain };
const sought = { ...scope, id: 4, expiryNs: '1250000000' };
const retire = { ...scope, id: 5 };
const issue = { expiryNs: '1100000000' };
const epoch = 1_000_000_000n;
const ackAt = 1_050_000_000n;
const fmt = String;
const hash = 'a'.repeat(64);
const frame = (track, pts) => ({ track, pts, aux: track === 'V' ? pts : pts * 48 / 1000,
  bytes: track === 'V' ? 613440 : 960, sha256: hash });
const oldFrames = [frame('V', 0), frame('A', 0), frame('V', 33367), frame('A', 40000), frame('A', 50000)];
const replacement = [frame('V', 1167833), frame('A', 1200000), frame('V', 1201200), frame('A', 1610000)];
const row = (kind, fields = {}) => ({ ...scope, kind, ...fields });
const queued = ({ track, pts, aux, bytes }, index, due) => row('pace-queued',
  { index, track, pts, aux, bytes, due: fmt(due), key: track === 'V' && index === 1 });
const paced = (frame, index, due) => {
  const queue = queued(frame, index, due);
  const code = frame.track === 'V' ? 1 : 0;
  return [queue,
    row('native-return', { track: frame.track, pts: frame.pts, aux: frame.aux, code,
      accepted: true, returned: true, refused: false }),
    { ...queue, kind: 'paced', at: fmt(due) },
    row('real-local-sdk', { track: frame.track, pts: frame.pts, sample: frame.aux, bytes: frame.bytes,
      phase: 'source', code, sdkTimestamp: Number(due / 1_000_000n), atNs: fmt(due), hash,
      width: 852, height: 480, matrix: 1, level: 1 }),
  ];
};
const neutralPixels = Buffer.alloc(613440, 128).fill(16, 0, 852 * 480);
const sha = value => createHash('sha256').update(value).digest('hex');
const warm = sha(neutralPixels);
for (let y = 110; y < 130; y++) neutralPixels.fill(92, y * 852 + 40, y * 852 + 72);
const neutralSDK = (track, hash) => row('real-local-sdk', { track, hash, phase: 'hold', pts: 0, sample: 0,
  code: track === 'N' ? 1 : 0, bytes: track === 'N' ? 613440 : 960, sdkTimestamp: 975, width: 852, height: 480 });
const pcmRemainder = { sample: 77760, samples: 64, sha256: hash };
const feed = [
  row('local-native-ready', { permitId: '' }),
  neutralSDK('N', warm), neutralSDK('N', sha(neutralPixels)), neutralSDK('A', sha(Buffer.alloc(960))),
  row('release-validated', { at: '995000000', cutoff: issue.expiryNs }),
  ...oldFrames.slice(0, 3).flatMap((frame, i) => paced(frame, i + 1, epoch + BigInt(frame.pts) * 1000n)),
];
const successor = [
  row('proof-predecessor-closed', { cursorId: 3, seekId: 4, atNs: fmt(ackAt), retainedOrdinal: 4,
    ...oldFrames[3], videoFrames: 2, audioBlocks: 1 }),
  ...replacement.flatMap((frame, i) => paced(frame, i + 1, ackAt + BigInt(Math.max(1200000, frame.pts) - 1200000) * 1000n)),
  row('native-continuation', { stage: 'seal', completePrefix: true, ownerClosed: true }),
  { kind: 'proof-sdk-mapped', member: 'libagora_rtc_sdk.so' },
  { kind: 'proof-service-close', generation: release.generation, ok: true },
];
const witness = {
  issue, issueAt: 980_000_000n, release: scope, releaseAt: 990_000_000n, seek: sought, retire,
  seekWrite: { before: 1_034_000_000n, after: 1_034_000_001n },
  oracle: { source: [...oldFrames, ...replacement], seek: replacement, pcmRemainder },
  replies: [
    { event: 'hello' }, { event: 'permit' }, { event: 'sent' },
    { ...sought, event: 'controlled', atNs: fmt(ackAt) },
    { ...scope, event: 'playback-terminal', cursorId: 4, atNs: '1480000000',
      pts: 1620000, audioSamples: 1440, audioBlocks: 3, videoFrames: 4, pcmRemainder },
    { ...retire, event: 'retired' },
  ],
  credits: ['P'], state: { closed: true, code: 0, signal: null },
};
const successful = verifyNative({ ...witness, diagnostics: [...feed, ...successor] });
assert.equal(successful.result, 'pass');
assert.equal(successful.skipped, 2);
assert.throws(() => verifyNative({
  ...witness, diagnostics: [...feed, queued(oldFrames[3], 4, epoch + 40_000_000n), ...successor],
}), error => error.proofCode === 'predecessor-observed-past-cutover' &&
  error.counts.firstUnexpectedOrdinal === 4 && error.counts.observedPredecessor === 4 &&
  error.counts.provedPredecessor === 3);
assert.throws(() => verifyNative({
  ...witness, diagnostics: [...feed.filter(row => !(row.track === 'A' && row.pts === 0 && row.kind === 'native-return')), ...successor],
}), error => error.proofCode === 'predecessor-disposition-missing' &&
  error.counts.observedPredecessor === 3 && error.counts.provedPredecessor === 2);
assert.throws(() => verifyNative({
  ...witness, diagnostics: [...feed, queued(oldFrames[4], 5, epoch + 50_000_000n), ...successor],
}), error => error.proofCode === 'predecessor-observed-past-cutover' && error.counts.firstUnexpectedOrdinal === 5);
console.log('14 inert protocol checks passed');
