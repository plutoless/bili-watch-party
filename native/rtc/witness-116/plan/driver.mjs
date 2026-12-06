import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { exchangeNative, parseFD6, verifyNative, writeFD0 } from './protocol.mjs';
import { closeOwnedChild, readAndCloseOpening } from './child-cleanup.mjs';

import { readOpeningRecord } from '/app/src/opening-reader-frame.js';
import { withPublisherInput } from '/app/src/publisher-input.js';

const offline = '/proof/publisher-witness';
const bundle = '/opt/bili-rtc';
const fixture = '/scratch/synthetic.mp4';
const manifestPin = '97bb51f83e7ae520f3868075a474f5325480eecdbd23fe3a10cdae73fc0c3c3b';
const pinnedManifest = readFileSync('/plan/runtime.json');
const { files: members } = JSON.parse(pinnedManifest);
const profilePin = members['raw-profile.json'];
const elfPin = process.argv[2];
assert.match(elfPin, /^[a-f0-9]{64}$/);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const emit = (kind, fields = {}) => console.log(JSON.stringify({ kind, ...fields }));
emit('phase', { phase: 'preflight' });
const identity = stat => {
  assert(stat.isFile());
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
};
const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C', HOME: '/scratch', TMPDIR: '/scratch' };
const libraryEnv = { ...env, LD_LIBRARY_PATH: bundle };

assert.deepEqual([process.platform, process.arch, process.getuid(), process.getgid()], ['linux', 'x64', 1000, 1000]);
assert.equal(hash(readFileSync(offline)), elfPin);
assert.equal(process.env.RELEASE_SHA, '6c387c2855f50483eaaf50c40ca83e410c519d16');
assert.deepEqual([process.version, process.versions.modules, process.versions.napi], ['v24.23.0', '137', '10']);
assert.equal(hash(pinnedManifest), manifestPin);
assert.deepEqual(readFileSync(bundle + '/runtime.json'), pinnedManifest);
for (const [member, pin] of Object.entries(members)) {
  assert(lstatSync(bundle + '/' + member).isFile());
  assert.equal(hash(readFileSync(bundle + '/' + member)), pin, member);
}
const profile = JSON.parse(readFileSync(bundle + '/raw-profile.json'));
assert.deepEqual([profile.width, profile.height, profile.sourceFrameRate, profile.framesPerSecond,
  profile.initialRecordCount, profile.publisherInput, profile.roomPlaybackControls],
[852, 480, '30000/1001', 30, 6, 'decoded-fd', true]);
const sourceFd = openSync(fixture, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
const sourceIdentity = identity(fstatSync(sourceFd, { bigint: true }));
const fixturePin = hash(readFileSync('/proc/self/fd/' + sourceFd));
emit('preflight', { proofPublisherSha256: elfPin, fixtureSha256: fixturePin, profileSha256: profilePin, manifestSha256: manifestPin });
const verifySource = () => {
  const stat = fstatSync(sourceFd, { bigint: true });
  assert.equal(stat.mode & 0o7777n, 0o400n);
  assert.equal(identity(stat), sourceIdentity);
  assert.equal(identity(lstatSync(fixture, { bigint: true })), sourceIdentity);
  assert.equal(hash(readFileSync('/proc/self/fd/' + sourceFd)), fixturePin);
};
verifySource();

// The retained oracle's strict independent framehash/PCM decode, with short-fixture bounds.
function decode(args, maxBuffer) {
  const result = spawnSync('/usr/bin/ffmpeg', [
    '-nostdin', '-loglevel', 'error', '-hide_banner', '-nostats', '-xerror', '-err_detect', 'explode', '-threads', '1',
    '-filter_threads', '1', '-copyts', '-noautorotate', '-protocol_whitelist', 'file', '-f', 'mov',
    '-enable_drefs', '0', '-i', '/proc/self/fd/3', ...args,
  ], { env, stdio: ['ignore', 'pipe', 'pipe', sourceFd], timeout: 3500, killSignal: 'SIGKILL', maxBuffer });
  assert.equal(result.status, 0, result.error?.message ?? String(result.stderr));
  assert.equal(result.stderr.length, 0);
  verifySource();
  return result.stdout;
}

function oracle() {
  const framehash = String(decode(['-an', '-map', '0:v:0', '-vf', 'settb=AVTB',
    '-pix_fmt', '+yuv420p', '-fps_mode', 'passthrough', '-enc_time_base', '1:1000000',
    '-threads:v', '1', '-f', 'framehash', '-'], 64 * 1024));
  assert.match(framehash, /#tb 0: 1\/1000000/);
  const video = framehash.split('\n').filter(line => line && !line.startsWith('#')).map((line, index) => {
    const [, , pts, , size, sha256] = line.split(',').map(field => field.trim());
    assert.match(sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual([Number(pts), Number(size)], [Math.round(index * 100100 / 3), 613440]);
    return { track: 'V', pts: Number(pts), aux: Number(pts), bytes: Number(size), sha256 };
  });
  const pcm = decode(['-vn', '-map', '0:a:0', '-af',
    'aresample=48000:osf=s16:ochl=mono,asettb=1/48000', '-c:a', 'pcm_s16le', '-f', 's16le', '-'], 512 * 1024);
  assert.deepEqual([video.length, pcm.length], [48, (162 * 480 + 64) * 2]);
  const audio = Array.from({ length: 162 }, (_, index) => {
    const offset = index * 960;
    return { track: 'A', pts: index * 10000, aux: index * 480, bytes: 960,
      sha256: hash(pcm.subarray(offset, offset + 960)) };
  });
  const pcmRemainder = { sample: 162 * 480, samples: 64, sha256: hash(pcm.subarray(162 * 960)) };
  const order = (pictures, blocks) => [...pictures, ...blocks].sort((left, right) => left.pts - right.pts);
  const observed = { fixtureSha256: fixturePin, videoCount: video.length, pcmBlockCount: audio.length,
    source: order(video, audio), seek: order(video.slice(35), audio.slice(120)), pcmRemainder };
  emit('synthetic-oracle', observed);
  return observed;
}

function childState(child, onError) {
  const state = { closed: false };
  child.on('error', error => {
    state.error ??= error;
    onError?.(error);
  });
  child.once('close', (code, signal) => { Object.assign(state, { closed: true, code, signal }); });
  return state;
}

async function until(get, timeout, label, state, allowClose = false) {
  const expires = performance.now() + timeout;
  do {
    if (state?.error) throw state.error;
    const result = get();
    if (result) return result;
    if (state?.closed && !allowClose) {
      throw Object.assign(new Error(label + ' lost child: ' + JSON.stringify(state)), { proofCode: 'child-closed' });
    }
    await sleep(2);
  } while (performance.now() < expires);
  throw Object.assign(new Error(label + ' timed out'), { proofCode: 'observation-timeout' });
}

async function openingRecords() {
  emit('phase', { phase: 'opening-reader' });
  const reader = spawn(bundle + '/reader', [], { cwd: '/scratch', env: libraryEnv,
    stdio: ['pipe', 'pipe', 'inherit', sourceFd] });
  let firstFailure;
  function latch(error) {
    if (firstFailure) return;
    firstFailure = error;
    emit('first-failure', { stage: 'opening-reader', code: error.proofCode ?? 'opening-reader-refused',
      error: error.stack ?? String(error) });
  }
  const state = childState(reader, latch);
  reader.stdin.on('error', latch);
  reader.stdout.on('error', latch);
  const { records, prefix } = await readAndCloseOpening({
    child: reader, state, emit, latch, firstError: () => firstFailure,
    waitClosed: (timeout, label) => until(() => state.closed, timeout, label),
    async collect() {
      const records = [];
      const prefix = [];
      const firstVideo = sourceOracle.source.find(row => row.track === 'V');
      const firstAudio = sourceOracle.source.find(row => row.track === 'A');
      verifySource();
      const bound = AbortSignal.timeout(2500);
      for (let index = 0; index < profile.initialRecordCount; index++) {
        if (firstFailure) throw firstFailure;
        reader.stdin.write('N');
        const record = await readOpeningRecord(reader.stdout, bound);
        assert(record, 'Opening reader returned early EOF');
        const { kind: track, pts, aux, key, payload } = record;
        const row = { index, track, pts, aux, key, bytes: payload.length, sha256: hash(payload) };
        assert(pts >= 0 && aux >= 0 && payload.length > 0);
        if (track === 'V' && !prefix.some(row => row.track === 'V')) {
          assert.deepEqual([key, pts, aux], [true, firstVideo.pts, firstVideo.aux]);
        }
        if (track === 'A' && pts === 0) {
          assert(payload.length >= 960);
          assert.equal(hash(payload.subarray(0, 960)), firstAudio.sha256);
        }
        prefix.push(row);
        records.push(record);
      }
      verifySource();
      assert(prefix.some(row => row.track === 'V' && row.pts === 0));
      assert(prefix.some(row => row.track === 'A' && row.pts === 0));
      return { records, prefix };
    },
  });
  emit('protected-opening', { sourceIdentity, records: prefix });
  return Buffer.concat(records.flatMap(({ kind, key, payload, pts, aux }) => {
    const header = Buffer.alloc(24);
    header[0] = kind.charCodeAt(0);
    header[1] = Number(key);
    header.writeUInt32LE(payload.length, 4);
    header.writeBigInt64LE(BigInt(pts), 8);
    header.writeBigInt64LE(BigInt(aux), 16);
    return [header, payload];
  }));
}

emit('phase', { phase: 'synthetic-oracle' });
const sourceOracle = oracle();
let relay;
try {
  relay = await openingRecords();
} catch (error) {
  try {
    closeSync(sourceFd);
    emit('source-close', { sourceIdentity, closed: true });
  } catch (closeError) {
    emit('source-close-failure', { error: String(closeError) });
  }
  throw error;
}
emit('phase', { phase: 'startup' });
const sample = createRequire(import.meta.url)(bundle + '/clock-binding.node').sample;
const { domain } = sample();
const now = () => {
  const reading = sample();
  assert.equal(reading.domain, domain);
  assert.equal(typeof reading.ns, 'bigint');
  return reading.ns;
};
assert.match(domain, /^linux-boottime:[a-f0-9-]+:time:\[\d+\]$/);
const generation = 1;
const profileId = hash(profilePin + '\n1:1');
const privatePath = '/scratch/publisher.input';
const inertBytes = Buffer.from(JSON.stringify({ appId: '11111111111111111111111111111111',
  channel: 'offline-only', uid: '1', token: 'offline-constructor-only', width: 852, height: 480 }));
verifySource();
const startupExpiry = String(now() + 4_000_000_000n);
const binding = ['item116-amd64-synthetic', 1, 'opening', 0, generation, domain, startupExpiry, profileId];
const startupId = 'profile:' + hash(JSON.stringify(binding));
const startup = { id: startupId, generation, domain, expiryNs: startupExpiry,
  profile: { id: profileId, startupId, generation, binding } };

const child = withPublisherInput(privatePath, inertBytes, privateFd => {
  const inputStat = fstatSync(privateFd);
  assert(inputStat.isFile() && inputStat.uid === 1000 && (inputStat.mode & 0o777) === 0o600 && inputStat.nlink === 0);
  assert.equal(hash(readFileSync('/proc/self/fd/' + privateFd)), hash(inertBytes));
  const readOnly = fd => {
    const [, flags] = /^flags:\s+([0-7]+)$/m.exec(readFileSync('/proc/self/fdinfo/' + fd, 'utf8')) ?? [];
    assert(flags && (Number.parseInt(flags, 8) & 3) === 0);
  };
  readOnly(privateFd);
  readOnly(sourceFd);
  return spawn(offline, ['1', '--linux-boottime', '--native-local', '--control-fd6'], {
    cwd: '/scratch',
    env: { ...libraryEnv, BILI_SAME_TRACK_NEUTRAL: '1', BILI_NATIVE_STARTUP: JSON.stringify(startup) },
    stdio: ['pipe', 'ignore', 'pipe', 'pipe', 'pipe', 'ignore', 'pipe', privateFd, 'pipe', sourceFd],
  });
});
const replies = [];
const diagnostics = [];
const credits = [];
let stage = 'startup';
let release;
let exchange;
let launchFailure;
function latch(error, fallback = 'protocol-refused') {
  if (launchFailure) return;
  launchFailure = error;
  emit('first-failure', { stage, code: error.proofCode ?? fallback, counts: error.counts,
    error: error.stack ?? String(error) });
}
const state = childState(child, error => latch(error, 'child-error'));
function streamFailure(error, code = 'stream-error') {
  state.error ??= error;
  latch(error, code);
}
emit('native-launched', { pid: child.pid, startup, sourceIdentity, bindingAuthority: 'standalone-synthetic' });
for (const fd of [0, 2, 3, 4, 6, 8]) child.stdio[fd].on('error', error => streamFailure(error));
for (const [fd, rows] of [[2, diagnostics], [6, replies]]) {
  function lineReceived(line) {
    let value;
    try { value = fd === 6 ? parseFD6(line) : JSON.parse(line); }
    catch (error) { if (fd === 6) streamFailure(error, 'fd6-invalid'); }
    if (value && typeof value === 'object' && !Array.isArray(value)) rows.push(value);
    emit(fd === 6 ? 'fd6' : 'native-stderr', value ? { row: value } : { line });
    if (rows.length > 2000) streamFailure(new Error('Diagnostic bound exceeded'), 'diagnostic-bound');
  }
  if (fd === 6) {
    let pending = '';
    child.stdio[fd].setEncoding('utf8').on('data', data => {
      pending += data;
      const lines = pending.split('\n');
      pending = lines.pop();
      if (pending.length > 65536 || lines.some(line => line.length > 65536)) {
        streamFailure(new Error('FD6 read bound exceeded'), 'fd6-invalid');
      } else {
        for (const line of lines) lineReceived(line);
      }
    }).once('end', () => {
      if (pending) streamFailure(new Error('Unterminated FD6 receipt'), 'fd6-invalid');
    });
  } else {
    createInterface({ input: child.stdio[fd], crlfDelay: Infinity }).on('line', lineReceived);
  }
}
child.stdio[4].on('data', data => {
  for (const credit of data.toString()) credits.push(credit);
  emit('fd4-credit', { credit: data.toString() });
  if (credits.join('') !== 'P' || !release) {
    streamFailure(new Error('Unexpected native media credit'), 'credit-invalid');
  } else {
    child.stdio[3].end(relay);
  }
});

try {
  exchange = await exchangeNative({
    domain, generation, cutoff: startupExpiry, now, oracle: sourceOracle,
    command(command) {
      stage = command.op;
      if (command.op === 'release') release = command;
      return writeFD0({ command, now, write: bytes => child.stdin.write(bytes),
        log: row => emit('fd0-command', row) });
    },
    reply: (get, timeout, label) => {
      if (label === 'Finish') stage = 'finish';
      return until(() => get(replies), timeout, label, state);
    },
    observe: (get, timeout, label) => until(() => get(diagnostics), timeout, label, state),
  });
} catch (error) {
  latch(error);
} finally {
  const receipt = await closeOwnedChild({ child, state, emit,
    waitClosed: (timeout, label) => until(() => state.closed, timeout, label) });
  if (!receipt.closed || receipt.code !== 0 || receipt.signal !== null || receipt.trouble.length) {
    stage = 'cleanup';
    latch(new Error('Owned child did not close cleanly'), 'child-cleanup');
  }
  try {
    try { verifySource(); } finally { closeSync(sourceFd); }
    emit('source-close', { sourceIdentity, verified: true, closed: true });
  } catch (error) {
    emit('source-close-failure', { error: String(error) });
    stage = 'source-cleanup';
    latch(error, 'source-cleanup');
  }
}
if (launchFailure) throw launchFailure;
try {
  const result = verifyNative({ replies, diagnostics, oracle: sourceOracle, ...exchange, credits, state });
  emit('component-result', { evidence: 'offline-amd64-sdk-sibling', ...result });
} catch (error) {
  stage = 'verification';
  latch(error, 'verifier-rejected');
  throw error;
}
