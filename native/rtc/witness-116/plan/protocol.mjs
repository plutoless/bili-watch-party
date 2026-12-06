import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const target = { pts: 1_200_000, sample: 57_600 };
// Independent I420 hold comparison at the fixed production raster.
const width = 852;
const height = 480;
const frameBytes = width * height * 3 / 2;
const hold = Buffer.alloc(frameBytes, 128);
hold.fill(16, 0, width * height);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const warmHash = sha(hold);
for (let row = 110; row < 130; row++) hold.fill(92, row * width + 40, row * width + 72);
const markedHash = sha(hold);
const silenceHash = sha(Buffer.alloc(960));

const exact = (row, scope, keys) => keys.every(key => row?.[key] !== undefined && row[key] === scope[key]);
const scoped = (row, scope) => exact(row, scope, ['id', 'generation', 'domain', 'incarnation', 'permitId']);
const nativeScope = (row, scope) => exact(row, scope, ['generation', 'incarnation', 'permitId']);
const raster = row => row.width === width && row.height === height && row.bytes === frameBytes;
const ns = value => {
  assert.match(value, /^[1-9][0-9]*$/);
  return BigInt(value);
};
const later = (a, b) => a > b ? a : b;
const nextMillis = at => (at / 1_000_000n + 1n) * 1_000_000n;
const secondPTS = 33_367;

export function writeFD0({ command, now, write, log }) {
  const bytes = JSON.stringify(command) + '\n';
  const before = now();
  const writable = write(bytes);
  const after = now();
  assert(after >= before, 'FD0 BOOTTIME regressed');
  log({ command, beforeNs: String(before), afterNs: String(after), writable });
  return { before, after };
}

function bracketRelation({ before, after }, boundary) {
  return after < boundary ? 'before' : before > boundary ? 'after' : 'overlap';
}

export function parseFD6(line) {
  const value = JSON.parse(line);
  assert(value !== null && typeof value === 'object' && !Array.isArray(value), 'FD6 receipt must be a JSON object');
  return value;
}

export function qualifiedNeutral(rows, scope) {
  const hold = rows.filter(row => row.kind === 'real-local-sdk' && row.generation === scope.generation &&
    row.phase === 'hold' && row.pts === 0 && row.sample === 0 && row.atNs === undefined &&
    Number.isSafeInteger(row.sdkTimestamp) && row.sdkTimestamp > 0);
  return rows.some(row => row.kind === 'local-native-ready' && nativeScope(row, scope)) &&
    [markedHash, warmHash].every(hash => hold.some(row => row.track === 'N' && row.hash === hash &&
      row.code === 1 && raster(row))) &&
    hold.some(row => row.track === 'A' && row.hash === silenceHash && row.code === 0 && row.bytes === 960);
}

function findSeekAnchor(rows, release, frame) {
  const original = rows.find(row => row.kind === 'pace-queued' && nativeScope(row, release) &&
    row.index === 1 && row.track === 'V' && row.pts === 0);
  const matches = row => row.track === 'V' && row.pts === secondPTS;
  const paced = rows.find(row => row.kind === 'paced' && nativeScope(row, release) && matches(row) &&
    row.aux === frame.aux && row.bytes === frame.bytes);
  const returned = rows.some(row => row.kind === 'native-return' && nativeScope(row, release) && matches(row) &&
    row.aux === frame.aux && row.accepted === true && row.returned === true && row.refused === false && row.code === 1);
  const sdk = rows.find(row => row.kind === 'real-local-sdk' && row.generation === release.generation &&
    row.phase === 'source' && matches(row) && row.sample === frame.aux && row.hash === frame.sha256 &&
    row.code === 1 && raster(row));
  if (!original || !paced || !returned || !sdk) return;
  const epoch = ns(original.due);
  const due = ns(paced.due);
  const at = ns(sdk.atNs);
  assert(due === epoch + BigInt(secondPTS) * 1000n && due <= ns(paced.at) && ns(paced.at) <= at &&
    sdk.sdkTimestamp === Number(due / 1_000_000n), 'Invalid native V33367 timing');
  return { epoch, at };
}

// Item 115's native exchange, with one Seek and the initial live cutoff.
export async function exchangeNative({ domain, generation, cutoff, now, command, reply, observe, oracle }) {
  const hello = { id: 1, op: 'hello', generation: 0, domain, incarnation: '', permitId: '' };
  command(hello);
  const greeting = await reply(rows => rows.find(row => row.id === 1 || row.event === 'startup-close'), 3800, 'Hello');
  assert(exact(greeting, hello, ['id', 'generation', 'domain', 'permitId']) && greeting.event === 'hello' &&
    typeof greeting.incarnation === 'string' && greeting.incarnation, 'Invalid native Hello');
  const scope = { generation, domain, incarnation: greeting.incarnation, permitId: '' };
  await observe(rows => qualifiedNeutral(rows, scope), 900, 'ready, marked neutral and silence');
  const issue = { ...scope, id: 2, op: 'issue', expiryNs: cutoff };
  assert(now() < ns(cutoff), 'Startup cutoff expired');
  const issueAt = command(issue).before;
  const permit = await reply(rows => rows.find(row => row.id === 2), 850, 'Issue');
  scope.permitId = scope.incarnation + '-permit';
  assert(scoped(permit, { ...issue, permitId: scope.permitId }) &&
    permit.event === 'permit' && permit.expiryNs === cutoff, 'Invalid native Issue');

  const release = { ...scope, id: 3, op: 'release' };
  assert(now() < ns(cutoff), 'Release cutoff expired');
  const releaseAt = command(release).before;
  const sent = await reply(rows => rows.find(row => row.id === 3), 1200, 'Release');
  assert(scoped(sent, release) && sent.event === 'sent' && sent.outcome === 'sent' &&
    sent.reason === 'pair-accepted' && sent.sent === true && sent.spent === true &&
    sent.videoAccepted === true && sent.audioAccepted === true, 'Invalid native Release');
  const frame = oracle.source.find(row => row.track === 'V' && row.pts === secondPTS);
  const anchor = await observe(rows => findSeekAnchor(rows, release, frame), 500, 'accepted V33367');

  const seekAt = now();
  assert(releaseAt <= anchor.epoch && anchor.at <= seekAt, 'Seek preceded the accepted V33367 trigger');
  const seek = { ...scope, ...target, id: 4, op: 'seek', expiryNs: String(seekAt + 4_000_000_000n) };
  const seekWrite = command(seek);
  assert(seekAt <= seekWrite.before && seekWrite.before <= seekWrite.after, 'Invalid Seek write bracket');
  const controlled = await reply(rows => rows.find(row => row.id === 4 || row.event === 'playback-terminal'), 4000, 'Seek');
  assert(scoped(controlled, seek) && controlled.event === 'controlled' && controlled.op === 'seek' &&
    controlled.pts === target.pts && controlled.sample === target.sample && controlled.playing === true &&
    controlled.cursorId === seek.id && seekWrite.before <= ns(controlled.atNs) &&
    ns(controlled.atNs) < ns(seek.expiryNs) && ns(controlled.atNs) <= now(), 'Invalid native Seek');
  const finish = await reply(rows => rows.find(row => row.event === 'playback-terminal'), 3800, 'Finish');
  assert(scoped(finish, release) && finish.cursorId === seek.id && ns(finish.atNs) >= ns(controlled.atNs) &&
    ns(finish.atNs) <= now(), 'Invalid native Finish scope');
  assert.deepEqual([finish.outcome, finish.reason], ['finished', 'clean-eof']);

  const retire = { ...scope, id: 5, op: 'retire' };
  command(retire);
  const retired = await reply(rows => rows.find(row => row.id === 5), 5300, 'Retire');
  assert(scoped(retired, retire) && retired.event === 'retired', 'Invalid native Retire');
  assert.deepEqual([retired.outcome, retired.spent, retired.teardowns], ['sent', true, 1]);
  return { issue, issueAt, release, releaseAt, seek, seekWrite, retire };
}

export function verifyNative({ replies, diagnostics, oracle, issue, issueAt, release, releaseAt, seek, seekWrite, retire, credits, state }) {
  assert.deepEqual([state.closed, state.code, state.signal, state.error], [true, 0, null, undefined]);
  assert.deepEqual(credits, ['P']);
  assert.deepEqual(replies.map(row => row.event), ['hello', 'permit', 'sent', 'controlled', 'playback-terminal', 'retired']);
  const [, , , ack, finish, retired] = replies;
  assert(scoped(ack, seek) && scoped(finish, release) && scoped(retired, retire));
  assert.equal(finish.cursorId, seek.id);
  const kinds = new Set(['release-validated', 'pace-queued', 'paced', 'pace-dropped', 'native-return']);
  const [validated, ...pacing] = diagnostics.filter(row => kinds.has(row.kind));
  assert(validated?.kind === 'release-validated' && scoped(validated, release));
  assert.equal(validated.cutoff, issue.expiryNs);
  const epoch = ns(pacing[0].due);
  assert(releaseAt <= ns(validated.at) && ns(validated.at) <= epoch && epoch < ns(validated.cutoff));
  const seekStart = pacing.findIndex((row, index) => index > 0 && row.kind === 'pace-queued' && row.index === 1);
  assert(seekStart > 0, 'Missing Seek pacing epoch');
  const accepted = [];
  const drops = [];
  let lastDue = epoch;
  let lastAt = epoch;

  function segment(rows, frames, anchor, origin, bound, complete, cursorId) {
    const key = row => row.track + ':' + row.pts;
    const ordinals = new Map(frames.map((frame, i) => [key(frame), i]));
    const groups = new Map();
    let previous = -1;
    for (const row of rows) {
      const ordinal = ordinals.get(key(row));
      assert(ordinal !== undefined && ordinal >= previous && nativeScope(row, release) &&
        row.aux === frames[ordinal].aux, 'Observed row is outside the authored cursor');
      const group = groups.get(ordinal) ?? [];
      groups.set(ordinal, group);
      const ranks = { 'pace-queued': 0, 'native-return': 1, 'pace-dropped': 1, paced: 2 };
      assert(!group.length || ranks[row.kind] > ranks[group.at(-1).kind], 'Duplicate or disordered cursor disposition');
      group.push(row);
      previous = ordinal;
    }

    const proved = new Set();
    const video = frames.filter(frame => frame.track === 'V');
    for (const [ordinal, group] of groups) {
      const frame = frames[ordinal];
      const due = anchor + BigInt(Math.max(origin, frame.pts) - origin) * 1000n;
      const videoIndex = video.indexOf(frame);
      const endPts = frame.track === 'A' ? frame.pts + 10_000 :
        video[videoIndex + 1]?.pts ?? (2 * frame.pts - video[videoIndex - 1].pts);
      const end = anchor + BigInt(endPts - origin) * 1000n;
      const code = frame.track === 'V' ? 1 : 0;
      assert(due <= bound, 'Observed cursor slot contradicts receipt time');
      for (const row of group) {
        if (row.kind === 'native-return') {
          assert(row.accepted === true && row.returned === true && row.refused === false && row.code === code,
            'Contradictory native return');
          continue;
        }
        assert(row.index === ordinal + 1 && row.bytes === frame.bytes &&
          row.key === (frame.track === 'V' && ordinal === 0) && ns(row.due) === due,
        'Observed pacing identity is outside the authored cursor');
        if (row.kind === 'pace-queued') continue;
        const at = ns(row.at);
        assert(at >= lastAt && at <= bound, 'Invalid cursor disposition time');
        lastAt = at;
        if (row.kind === 'pace-dropped') {
          assert(['pacer', 'owner-admission'].includes(row.phase) && ns(row.end) === end && at >= end);
        } else {
          assert(at >= due && at < end, 'Invalid paced record time');
        }
      }

      const shape = group.map(row => row.kind).join('/');
      assert(!shape.includes('pace-dropped/paced'), 'Drop and accepted pace conflict');
      if (shape === 'pace-queued/pace-dropped') {
        const drop = group[1];
        drops.push({ cursorId, track: frame.track, pts: frame.pts, phase: drop.phase, end: drop.end, at: drop.at });
      } else if (shape === 'pace-queued/native-return/paced') {
        accepted.push({ frame, due, at: ns(group[2].at), code, cursorId });
        lastDue = due;
      } else {
        continue;
      }
      proved.add(frame);
    }
    if (complete) assert.equal(proved.size, frames.length, 'Incomplete replacement cursor');
    return { observed: new Set([...groups.keys()].map(ordinal => frames[ordinal])), proved };
  }

  const anchor = findSeekAnchor(diagnostics, release,
    oracle.source.find(row => row.track === 'V' && row.pts === secondPTS));
  const ackAt = ns(ack.atNs);
  const expiresAt = ns(seek.expiryNs);
  assert(anchor?.epoch === epoch && anchor.at <= seekWrite.before && seekWrite.before <= seekWrite.after &&
    seekWrite.before <= ackAt && ackAt < expiresAt, 'Invalid Seek trigger or timing');
  const cutovers = diagnostics.filter(row => row.kind === 'proof-predecessor-closed');
  const old = segment(pacing.slice(0, seekStart), oracle.source, epoch, 0, ackAt, false, release.id);
  const { cutover, replaced, skipped } = accountPredecessor({
    cutovers, frames: oracle.source, replacement: oracle.seek, observed: old.observed,
    dispositions: old.proved, release, seek, ackAt,
  });
  assert.deepEqual([cutover.videoFrames, cutover.audioBlocks],
    ['V', 'A'].map(track => accepted.filter(item => item.frame.track === track).length));
  const seekEpoch = ns(pacing[seekStart].due);
  assert.equal(seekEpoch, later(ackAt, nextMillis(lastDue)), 'Invalid replacement epoch');
  segment(pacing.slice(seekStart), oracle.seek, seekEpoch, target.pts, ns(finish.atNs), true, seek.id);

  const sdk = diagnostics.filter(row => row.kind === 'real-local-sdk');
  const readyScope = { ...release, permitId: '' };
  assert(qualifiedNeutral(diagnostics.filter(row => row.kind !== 'real-local-sdk' ||
    Number.isSafeInteger(row.sdkTimestamp) && BigInt(row.sdkTimestamp) <= issueAt / 1_000_000n), readyScope));
  let cursor = 0;
  let lastSDK = releaseAt;
  const neutral = { V: 0, A: 0 };
  for (const row of sdk) {
    assert.equal(row.generation, release.generation);
    assert(Number.isSafeInteger(row.sdkTimestamp) && row.sdkTimestamp > 0);
    const timestamp = BigInt(row.sdkTimestamp);
    if (row.phase === 'hold' && row.pts === 0 && row.sample === 0 && timestamp <= releaseAt / 1_000_000n &&
        (row.track === 'N' || row.track === 'A' && row.hash === silenceHash && row.bytes === 960)) {
      assert(cursor === 0 && row.atNs === undefined);
      if (row.track === 'N') {
        assert(raster(row) && [markedHash, warmHash].includes(row.hash) && row.code === 1);
        neutral.V++;
      } else {
        assert.equal(row.code, 0);
        neutral.A++;
      }
      continue;
    }
    const entry = accepted[cursor];
    const matchesEntry = entry && row.track === entry.frame.track && row.pts === entry.frame.pts &&
      row.sample === entry.frame.aux && row.hash === entry.frame.sha256 && row.bytes === entry.frame.bytes &&
      timestamp === entry.due / 1_000_000n && row.code === entry.code;
    cursor++;
    assert(matchesEntry, 'Missing or mismatched real SDK row');
    if (row.phase === 'source') {
      const at = ns(row.atNs);
      assert(at >= entry.at && at >= lastSDK && at <= ns(finish.atNs));
      if (entry.cursorId === release.id) assert(at <= ns(ack.atNs));
      lastSDK = at;
    } else {
      assert(row.phase === 'hold' && row.track === 'A' && cursor <= 2 && row.atNs === undefined);
    }
    if (row.track === 'V') assert(raster(row) && row.matrix === 1 && row.level === 1);
  }
  assert.equal(cursor, accepted.length, 'Missing real SDK row');
  assert(neutral.V >= 2 && neutral.A > 0, 'Incomplete neutral setup');
  const picked = (cursorId, track, pts) => accepted.some(item =>
    item.cursorId === cursorId && item.frame.track === track && item.frame.pts === pts);
  assert(picked(release.id, 'V', 0) && picked(release.id, 'A', 0) &&
    picked(release.id, 'V', 33_367) && picked(seek.id, 'V', 1_167_833) &&
    picked(seek.id, 'A', 1_200_000) && picked(seek.id, 'V', 1_201_200));
  const videoCount = accepted.filter(row => row.frame.track === 'V').length;
  const audioCount = accepted.length - videoCount;
  const lastPTS = Math.max(...accepted.filter(row => row.cursorId === seek.id)
    .map(({ frame }) => frame.pts + (frame.track === 'A' ? 10_000 : 0)));
  assert.deepEqual([finish.audioSamples, finish.pts], [finish.audioBlocks * 480, lastPTS]);
  assert.deepEqual([finish.videoFrames, finish.audioBlocks], [videoCount, audioCount]);
  assert.equal(finish.pts, 1_620_000);
  assert.deepEqual(finish.pcmRemainder, oracle.pcmRemainder);
  const seals = diagnostics.filter(row => row.kind === 'native-continuation' && row.stage === 'seal');
  assert.equal(seals.length, 1);
  assert(scoped(seals[0], release) && seals[0].completePrefix && seals[0].ownerClosed);
  assert.deepEqual(diagnostics.filter(row => row.kind === 'proof-sdk-mapped'),
    [{ kind: 'proof-sdk-mapped', member: 'libagora_rtc_sdk.so' }]);
  const closes = diagnostics.filter(row => row.kind === 'proof-service-close');
  assert.deepEqual(closes, [{ kind: 'proof-service-close', generation: release.generation, ok: true }]);
  return { videoCount, audioCount, neutral, predecessorCount: old.proved.size, seekEpoch: String(seekEpoch),
    result: 'pass', forwardBypassProved: true, replaced: replaced.length, skipped: skipped.length,
    predecessor: cutover,
    seekTiming: { openingEpoch: String(epoch), secondVideoSDKReturn: String(anchor.at),
      writeBeforeNs: String(seekWrite.before), writeAfterNs: String(seekWrite.after),
      acknowledgedAt: ack.atNs, expiryNs: seek.expiryNs,
      writeVsAck: bracketRelation(seekWrite, ackAt), writeVsExpiry: bracketRelation(seekWrite, expiresAt) },
    replacementDispositions: oracle.seek.length, drops, finish, retired };
}


// A taken record requires a disposition. A retained or unread record is
// replaced only after the worker confirms closure of the predecessor decoder.
export function accountPredecessor({ cutovers, frames, replacement, observed, dispositions, release, seek, ackAt }) {
  assert.equal(cutovers.length, 1, 'Missing or duplicate predecessor closure');
  const [cutover] = cutovers;
  assert(nativeScope(cutover, release) && cutover.cursorId === release.id && cutover.seekId === seek.id &&
    ns(cutover.atNs) === ackAt, 'Predecessor closure scope mismatch');
  const index = cutover.retainedOrdinal - 1;
  assert(Number.isSafeInteger(index) && index >= 2 && index < frames.length, 'Invalid retained ordinal');
  const head = frames[index];
  assert.deepEqual([cutover.track, cutover.pts, cutover.aux], [head.track, head.pts, head.aux]);
  const replaced = frames.slice(index);
  const counts = { retainedOrdinal: cutover.retainedOrdinal, observedPredecessor: observed.size,
    provedPredecessor: dispositions.size };
  function refuse(code, message) {
    throw Object.assign(new Error(message), { proofCode: code, counts });
  }
  const firstUnexpected = replaced.findIndex(frame => observed.has(frame));
  if (firstUnexpected !== -1) {
    counts.firstUnexpectedOrdinal = cutover.retainedOrdinal + firstUnexpected;
    refuse('predecessor-observed-past-cutover', 'Predecessor observation at or beyond retained record');
  }
  const taken = frames.slice(0, index);
  if (taken.some(frame => !observed.has(frame) || !dispositions.has(frame))) {
    refuse('predecessor-disposition-missing', 'Incomplete predecessor dispositions or predecessor disposition gap');
  }
  const skipped = replaced.filter(frame => !replacement.some(next => next.track === frame.track && next.pts === frame.pts));
  assert(skipped.length > 0, 'No forward bypass observed');
  return { cutover, replaced, skipped };
}
