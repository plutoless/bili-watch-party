import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate as turn } from 'node:timers/promises';
import test from 'node:test';
import { configuredAgoraRtc, credentialLifetimeMs } from '../src/agora-rtc.js';
import { createDetachedOpeningOwner, openingAcceptedPair } from '../src/detached-opening-owner.js';
import { openingWindowMs } from '../src/opening-clock.js';
import { createRoomOpening } from '../src/room-opening.js';
import { createRtcMedia } from '../src/rtc-media.js';
import { createRtcPublisher } from '../src/rtc-publisher.js';
import { loadPackagedRtcRuntime } from '../src/rtc-runtime.js';

const playbackManifest = 'c3b5eaac194d59927799a6a71d871d47d1b57fdd90d0be577560cb01ea4f28c2';

async function temporaryDirectory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bili-rtc-timing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('RTC runtime gate keeps other verified decoded manifests opening-only', async t => {
  const digest = value => createHash('sha256').update(value).digest('hex');
  for (const roomPlaybackControls of [undefined, true]) {
    const directory = await temporaryDirectory(t);
    const contents = {
      'profile.mjs': `
        let attempts = 0;
        export function verifyRuntime() {
          if (process.env.BILI_TEST_COLD_PROFILE && (++attempts === 1 || process.env.BILI_TEST_COLD_PROFILE === 'always')) {
            throw new Error('synthetic cold native check');
          }
          return true;
        }
        export function prepareProfile() {}
        export function rawDisplayAspect() {}`,
      'clock-binding.node': 'inert clock input',
      reader: 'inert reader',
      publisher: 'inert publisher',
    };
    const files = Object.fromEntries(Object.entries(contents).map(([name, bytes]) => [name, digest(bytes)]));
    const manifest = JSON.stringify({
      version: 1, target: { platform: 'linux', arch: 'arm64', abi: 'synthetic' }, files,
      profile: { name: 'decoded-fixture', width: 852, height: 480, maxDurationMs: 30_000, initialRecordCount: 6,
        publisherInput: 'decoded-fd', videoCodec: 'h264', audioSampleRate: 48_000, roomPlaybackControls },
    });
    for (const [name, bytes] of Object.entries({ ...contents, 'runtime.json': manifest })) {
      await writeFile(join(directory, name), bytes, { mode: 0o500 });
    }
    await chmod(directory, 0o500);
    try {
      const env = { BILI_RTC_RUNTIME: 'owned', BILI_RTC_BUNDLE_DIR: directory, BILI_RTC_RUNTIME_SHA256: digest(manifest) };
      const options = { platform: 'linux', arch: 'arm64',
        loadClock: () => ({ sample: () => ({ domain: 'linux-boottime:abcd:time:[1]', ns: 1n }) }),
        spawnPublisher: () => assert.fail('Runtime verification must not launch a publisher'),
      };
      const runtime = await loadPackagedRtcRuntime(env, options);
      try {
        const publisher = runtime.acquirePublisher({ duration: 30 });
        assert.equal(publisher.playbackReceipts, false);
        assert.equal(publisher.positionedOpening, false);
      } finally {
        await runtime.close();
      }
      try {
        process.env.BILI_TEST_COLD_PROFILE = 'once';
        await assert.rejects(loadPackagedRtcRuntime(env, options), /does not match the approved bundle/);
        const serving = await loadPackagedRtcRuntime(env, { ...options, serviceStartup: true });
        await serving.close();
        process.env.BILI_TEST_COLD_PROFILE = 'always';
        await assert.rejects(loadPackagedRtcRuntime(env, { ...options, serviceStartup: true }), /does not match the approved bundle/);
      } finally {
        delete process.env.BILI_TEST_COLD_PROFILE;
      }
      let loadedClock = false;
      const mustRefuse = { ...options, loadClock() { loadedClock = true; return options.loadClock(); } };
      await assert.rejects(loadPackagedRtcRuntime({ ...env, BILI_RTC_RUNTIME_SHA256: playbackManifest }, mustRefuse),
        /does not match the approved bundle/);
      const publisher = join(directory, 'publisher');
      await chmod(directory, 0o700);
      await chmod(publisher, 0o700);
      await writeFile(publisher, 'changed publisher');
      await chmod(publisher, 0o500);
      await chmod(directory, 0o500);
      await assert.rejects(loadPackagedRtcRuntime(env, mustRefuse), /does not match the approved bundle/);
      assert.equal(loadedClock, false, 'Unverified bytes must not reach the clock loader');
    } finally {
      await chmod(directory, 0o700);
    }
  }
});

test('RTC runtime gate exposes playback receipts for the qualified manifest', {
  skip: !process.env.BILI_TEST_RTC_CONTROLS_BUNDLE && 'Mount the qualified runtime on its pinned Linux ARM64 verifier ABI',
}, async () => {
  const runtime = await loadPackagedRtcRuntime({
    BILI_RTC_RUNTIME: 'owned',
    BILI_RTC_BUNDLE_DIR: process.env.BILI_TEST_RTC_CONTROLS_BUNDLE,
    BILI_RTC_RUNTIME_SHA256: playbackManifest,
  }, { spawnPublisher: () => assert.fail('Runtime verification must not launch a publisher') });
  try {
    const publisher = runtime.acquirePublisher({ duration: 30 });
    assert.equal(publisher.playbackReceipts, true);
    assert.equal(publisher.positionedOpening, true);
  } finally {
    await runtime.close();
  }
});

test('qualified decoded publisher admits long sources independent of the first grant', async t => {
  const profile = { name: 'decoded-source-x64', width: 852, height: 480, initialRecordCount: 6,
    renewableAccess: true, publisherInput: 'decoded-fd', roomPlaybackControls: true, videoCodec: 'h264', audioSampleRate: 48000 };
  const contents = { 'profile.mjs': 'export const verifyRuntime=()=>true, prepareProfile=()=>{}, rawDisplayAspect=()=>null;',
    'clock-binding.node': 'fixture', reader: 'reader', publisher: 'publisher' };
  const directory = await temporaryDirectory(t);
  const sha = value => createHash('sha256').update(value).digest('hex');
  const manifest = JSON.stringify({ version: 1, target: { platform: 'linux', arch: 'x64', abi: 'fixture' },
    files: Object.fromEntries(Object.entries(contents).map(([key, value]) => [key, sha(value)])), profile });
  for (const [name, bytes] of Object.entries({ ...contents, 'runtime.json': manifest })) {
    await writeFile(join(directory, name), bytes, { mode: 0o500 });
  }
  await chmod(directory, 0o500);
  try {
    const runtime = await loadPackagedRtcRuntime({ BILI_RTC_RUNTIME: 'owned', BILI_RTC_BUNDLE_DIR: directory,
      BILI_RTC_RUNTIME_SHA256: sha(manifest) }, { platform: 'linux', arch: 'x64',
      loadClock: () => ({ sample: () => ({ domain: 'linux-boottime:abcd:time:[1]', ns: 1n }) }) });
    try {
      for (const seconds of [3600, 100000]) assert.equal(runtime.supportsDuration(seconds), true);
    } finally { await runtime.close(); }
  } finally { await chmod(directory, 0o700); }
});

test('RTC publisher and both audience roles receive separate 24-hour credentials', async t => {
  const inputDir = await temporaryDirectory(t);
  const certificate = '1'.repeat(32);
  const { AccessToken2, ServiceRtc } = createRequire(import.meta.url)('agora-token/src/AccessToken2');
  let wall = 1_800_000_000_999;
  let monotonic = 10_000;
  let publisherInput;
  const rtc = configuredAgoraRtc({
    BILI_RTC_RUNTIME: 'owned', AGORA_APP_ID: '0'.repeat(32), AGORA_APP_CERTIFICATE: certificate,
  }, {
    clockNow: () => monotonic,
    acquirePublisher: () => ({
      publisherVideo: { width: 852, height: 480 },
      launchPublisher(_request, _cursor, { fd }) { publisherInput = JSON.parse(readFileSync(fd)); },
    }),
  }, { wallNow: () => wall });

  const maximumDurationMs = credentialLifetimeMs - openingWindowMs - 1000;
  const scope = { roomId: 'synthetic-room', attempt: 1 };
  const generation = 1;
  const owner = rtc.acquirePublisher({ scope, generation, duration: maximumDurationMs / 1000, isCurrent: () => true });
  assert.equal(owner.credentialsCurrent(), false);
  assert.throws(() => owner.audience('host'), /no longer current/);
  function advance(ms) { wall += ms; monotonic += ms; }
  advance(openingWindowMs - 1);
  const launchedMonotonic = monotonic;
  owner.launchPublisher({ ...scope, generation, startup: { generation }, inputDir });
  assert.equal(owner.credentialsCurrent(), true);

  function signedExpiry({ token: serialized, channel, uid }, privileges, lifetime = 86_400) {
    const token = new AccessToken2();
    assert.equal(Boolean(token.from_string(serialized)), true);
    assert.equal(token.verifySignature(certificate), true);
    assert.equal(token.issueTs, Math.floor(wall / 1000));
    assert.equal(token.expire, lifetime);
    const [service] = token.services;
    assert.equal(service.__channel_name.toString(), channel);
    assert.equal(service.__uid.toString(), String(uid));
    assert.deepEqual(service.__privileges, Object.fromEntries(privileges.map(privilege => [privilege, lifetime])));
    return (token.issueTs + token.expire) * 1000;
  }

  const join = [ServiceRtc.kPrivilegeJoinChannel];
  const participant = rtc.participant('chat-synthetic', 1);
  assert.notEqual(participant.channel, publisherInput.channel);
  signedExpiry(participant, [...join, ServiceRtc.kPrivilegePublishAudioStream, ServiceRtc.kPrivilegePublishVideoStream], 120);
  const publisherExpiry = signedExpiry(publisherInput, [...join, ServiceRtc.kPrivilegePublishAudioStream,
    ServiceRtc.kPrivilegePublishVideoStream, ServiceRtc.kPrivilegePublishDataStream]);
  assert.equal(publisherExpiry, 1_800_086_410_000);
  advance(openingWindowMs - 1);
  const host = owner.audience('host');
  assert.equal(host.channel, publisherInput.channel);
  assert.equal(host.publisher, Number(publisherInput.uid));
  assert.equal(signedExpiry(host, join), publisherExpiry + 10_000);
  assert.ok(publisherExpiry >= wall + maximumDurationMs);
  advance(10_000);
  wall -= 2000;
  const guest = owner.audience('visitor');
  assert.equal(guest.channel, host.channel);
  assert.equal(guest.publisher, host.publisher);
  assert.notEqual(guest.uid, host.uid);
  assert.notEqual(guest.uid, host.publisher);
  assert.notEqual(host.uid, host.publisher);
  assert.equal(signedExpiry(guest, join), publisherExpiry + 18_000);
  advance(86_375_000);
  const lateHost = owner.audience('host');
  assert.equal(signedExpiry(lateHost, join), publisherExpiry + 86_393_000);
  assert.notEqual(lateHost.uid, host.uid);
  const lateWall = wall;
  wall = publisherExpiry;
  assert.equal(owner.credentialsCurrent(), false);
  assert.throws(() => owner.audience('host'), /no longer current/);
  wall = lateWall;
  monotonic = launchedMonotonic + 86_400_000;
  assert.equal(owner.credentialsCurrent(), false);
  assert.throws(() => owner.audience('visitor'), /no longer current/);
});


async function mediaFixture(t, renewable = false) {
  const inputDir = await temporaryDirectory(t);
  const path = join(inputDir, 'source');
  await writeFile(path, 'synthetic private source');
  let now = 10_000;
  let wallShift = 0;
  let atSigning;
  const deadlines = new Map();
  const publications = [];
  const renewals = [], replies = [];
  const pipe = Object.assign(new EventEmitter(), { write(line) {
    renewals.push(line.trim());
    const next = replies.shift() ?? 1;
    Promise.resolve(next).then(value => pipe.emit('data', Buffer.from([value])));
  } });
  const rtc = configuredAgoraRtc({
    BILI_RTC_RUNTIME: 'owned', AGORA_APP_ID: '0'.repeat(32), AGORA_APP_CERTIFICATE: '1'.repeat(32),
  }, {
    clockNow: () => now,
    acquirePublisher: () => ({ publisherVideo: { width: 852, height: 480 }, renewableAccess: renewable,
      launchPublisher() { return { stdio: { 10: pipe } }; } }),
  }, { wallNow() {
    const next = atSigning;
    atSigning = undefined;
    next?.();
    return 1_800_000_000_000 + now + wallShift;
  } });
  const media = createRtcMedia(rtc, {
    schedule(callback, delay) {
      deadlines.set(callback, delay);
      return () => deadlines.delete(callback);
    },
    publisher: {
      prepare(scope, _signal, authority) {
        const generation = publications.length + 1;
        const owner = rtc.acquirePublisher({
          scope, generation, isCurrent: authority.isCurrent, audienceReason: authority.audienceReason,
        });
        const cutoff = authority.startupWindow();
        owner.launchPublisher({ ...scope, generation, startup: { generation }, inputDir });
        const publication = {
          cutoff, bound: [], retired: 0, writes: 0, exact: true,
          loseTransport: authority.onLoss,
          prepared: Promise.resolve(),
          credentialRemainingMs: owner.credentialRemainingMs, renewPublisher: owner.renewPublisher, credentialsCurrent: owner.credentialsCurrent,
          renewAudience: (_role, binding, current) => owner.renewAudience(binding.audience.uid, current),
          bind(role, seatCurrent) {
            publication.bindStarted = now;
            try {
              const audience = owner.audience(role, seatCurrent);
              publication.bound.push(role);
              return { scope, proof: renewable ? randomUUID() : role + '-proof', audience };
            } catch (error) {
              publication.lastRefusal = error;
              throw error;
            }
          },
          verify(role, binding, proof) { return binding.proof === proof && (renewable || proof === role + '-proof'); },
          async release(grant) {
            await publication.beforeWrite?.promise;
            if (!grant.dispatch()) return;
            publication.writes++;
            await publication.afterWrite?.promise;
            return { scope, openingGapUs: publication.openingGapUs };
          },
          retire() { publication.retired++; return publication.exact; },
          resourcesClosed: () => publication.retired > 0,
          reconcileClose: () => publication.exact,
        };
        publications.push(publication);
        return publication;
      },
    },
  });
  return {
    media, publications, renewals, replies, deadlines, source: { path, duration: renewable ? 100000 : 30 },
    now: () => now,
    advanceTo(value) { now = value; },
    shiftWall(value) { wallShift = value; },
    whenSigning(callback) { atSigning = callback; },
    fireDeadline() {
      assert.equal(deadlines.size, 1);
      const [callback] = deadlines.keys();
      deadlines.delete(callback);
      return callback();
    },
  };
}

async function receivingRoom(t, resume = false, seats = { host: 'host-seat', guest: 'guest-seat' }) {
  const fixture = await mediaFixture(t);
  fixture.source.duration = 686;
  const room = createRoomOpening('synthetic-room', {
    media: fixture.media, room: () => ({ attempt: 1, status: 'ready', duration: 686 }),
    monotonic: fixture.now, now: fixture.now, saveTerminal() {}, clearParked() {},
    parkedRoom: resume ? { position: 254.016688, stoppedAt: 1000 } : undefined,
    source: () => fixture.source,
    seatCurrent: (role, seat) => seat === seats[role],
  });
  t.after(() => room.close());
  const observe = role => room.observe(role, role + '-seat');
  observe('host');
  for (const role of ['host', 'guest']) {
    assert.equal(room.command(role, role + '-seat', { action: resume && role === 'host' ? 'resume' : 'confirm', revision: room.observe(role, role + '-seat').revision }), true);
  }
  await turn();
  return { ...fixture, room, observe,
    report(role, view, action) {
      return room.command(role, role + '-seat', {
        action, revision: view.revision, publication: view.publication, proof: view.receiver.proof,
      });
    },
  };
}

function fd6Transport({ replyToRelease = true, onRetire, exitBeforeReceipts = false, exactRetire = true } = {}) {
  const ns = 10_000_000_000n;
  const domain = 'linux-boottime:abcd:time:[1]';
  const incarnation = 'publisher';
  const permitId = 'permit';
  const replies = new PassThrough();
  const demand = new PassThrough();
  const stop = new PassThrough();
  const wire = [];
  const releaseWritten = Promise.withResolvers();
  let release;
  function row(command, fields) {
    return { id: command.id, generation: command.generation, incarnation, domain, permitId, ...fields };
  }
  const send = (...rows) => replies.write(rows.map(item => JSON.stringify(item) + '\n').join(''));
  const acceptedPair = () => row(release, { event: 'sent', outcome: 'sent', reason: 'pair-accepted', sent: true,
    spent: true, videoAccepted: true, audioAccepted: true });
  const child = Object.assign(new EventEmitter(), {
    stdio: [null, null, null, new PassThrough(), demand, null, replies, null, stop],
    stdin: new Writable({
      write(bytes, _encoding, done) {
        const command = JSON.parse(bytes);
        wire.push(command);
        if (command.op === 'hello') send(row(command, { event: 'hello', permitId: '' }));
        if (command.op === 'issue') send(row(command, { event: 'permit', expiryNs: command.expiryNs }));
        if (command.op === 'release') {
          release = command;
          releaseWritten.resolve(release);
          if (replyToRelease) send(acceptedPair());
        }
        if (command.op === 'retire') {
          if (exitBeforeReceipts) child.emit('exit', 0, null);
          onRetire?.(release, send, row);
          if (exactRetire) send(row(command, { event: 'retired', outcome: 'sent', spent: true, teardowns: 1 }));
          void turn().then(() => {
            if (!exitBeforeReceipts) child.emit('exit', 0, null);
            child.emit('close', 0, null);
            replies.end();
            demand.end();
          });
        }
        done();
      },
    }),
  });
  return {
    ns, domain, child, wire, row, send, acceptedPair, releaseWritten,
    controlled(command, fields) {
      return row(command, { event: 'controlled', op: command.op, atNs: String(ns), ...fields });
    },
    finish(cursorId, fields) {
      return row(release, { event: 'playback-terminal', cursorId, outcome: 'finished', reason: 'clean-eof',
        pts: 30_000_000, atNs: String(ns), videoFrames: 3, audioBlocks: 3, audioSamples: 1440, ...fields });
    },
  };
}

async function fd6Room(t, { playbackReceipts = true, closeProfile = () => true, savedPosition, onReconcile, interruptPlayback,
  onRetire, exitBeforeReceipts, exactRetire, deferReaderClose = false } = {}) {
  const root = await temporaryDirectory(t);
  const path = join(root, 'source');
  await writeFile(path, 'synthetic private source');
  const transport = fd6Transport({ onRetire, exitBeforeReceipts, exactRetire });
  const { ns, domain, child } = transport;
  let publisherTime = ns;
  const terminalStates = [];
  const parkedWrites = [];
  const parkedSaved = Promise.withResolvers();
  let time = 0, deadline;
  const acknowledged = [];
  const targets = [];
  const launched = Promise.withResolvers();
  let publication, closeReader;
  const publisher = createRtcPublisher({
    root, cleanupWaitMs: 60,
    acquire: () => ({
      sample: () => ({ domain, ns: publisherTime }), playbackReceipts, closeProfile, positionedOpening: true,
      prepareProfile(input, records) {
        assert.equal(records[0].pts, 0);
        targets.push(input.target);
        return 'a'.repeat(64);
      },
      credentialsCurrent: () => true,
      audience: role => ({ uid: role }),
      launchReader({ ownCursor }) {
        const stdout = new PassThrough();
        const frame = Buffer.alloc(25);
        frame[1] = 1;
        frame.writeUInt32LE(1, 4);
        for (const kind of 'VAVA') {
          frame[0] = kind.charCodeAt(0);
          stdout.write(Buffer.from(frame));
        }
        const reader = Object.assign(new EventEmitter(), { pid: 123, stdout, stdin: new PassThrough() });
        let readerClosed = !deferReaderClose;
        closeReader = () => {
          readerClosed = true;
          stdout.end();
          reader.emit('close', 0, null);
        };
        ownCursor(() => {
          if (!readerClosed) return false;
          stdout.end();
          return true;
        });
        return reader;
      },
      launchPublisher() { launched.resolve(); return child; },
    }),
  });
  const media = createRtcMedia({ clockNow: () => Number(ns / 1_000_000n) }, { publisher });
  const seats = { host: 'host-seat', guest: 'guest-seat' };
  const room = createRoomOpening('room', {
    media: { prepare(input) {
      publication = media.prepare(input);
      if (onReconcile) {
        const reconcile = publication.reconcileClose;
        publication.reconcileClose = async parking => {
          const result = await reconcile(parking);
          onReconcile(result);
          return result;
        };
      }
      return publication;
    } },
    room: () => ({ attempt: 1, status: 'ready', duration: 30 }),
    source: () => ({ path, duration: 30 }),
    seatCurrent: (role, binding) => seats[role] === binding,
    interruptPlayback, saveTerminal: outcome => terminalStates.push(outcome),
    saveParked(position, stoppedAt) {
      parkedWrites.push({ position, stoppedAt });
      parkedSaved.resolve();
    },
    clearParked() {},
    ...(savedPosition !== undefined && { parkedRoom: { position: savedPosition, stoppedAt: Date.now() } }),
    emptySince: () => 8_000,
    monotonic: () => time,
    schedule(callback) {
      deadline = callback;
      return () => { deadline = undefined; };
    },
  });
  t.after(() => room.close());
  const observe = (role = 'host') => room.observe(role, seats[role]);
  if (savedPosition !== undefined) {
    assert.equal(room.command('host', seats.host, { action: 'resume', revision: observe().revision }), true);
  } else {
    assert.equal(room.command('host', seats.host, { action: 'confirm', revision: observe().revision }), true);
  }
  assert.equal(room.command('guest', seats.guest, { action: 'confirm', revision: observe().revision }), true);
  await launched.promise;
  await turn();
  const controls = publication.controls;
  if (controls) {
    const acknowledge = controls.acknowledgeSeek;
    controls.acknowledgeSeek = operation => {
      acknowledged.push(observe().control?.position);
      acknowledge(operation);
    };
  }
  for (const role of ['host', 'guest']) {
    const state = observe(role);
    assert.equal(room.command(role, seats[role], { action: 'ready', revision: state.revision,
      publication: state.publication, proof: state.receiver.proof }), true);
  }
  await turn();
  assert.equal(observe().phase, 'playing');
  let commandNumber = 0;
  const control = (action, position) => {
    const state = observe();
    return room.control('host', seats.host, { action, position, publication: state.publication,
      controlRevision: state.control?.revision, commandId: String(++commandNumber) });
  };
  return {
    ...transport, release: await transport.releaseWritten.promise, publication, terminalStates, parkedWrites, parkedSaved: parkedSaved.promise, acknowledged, observe, control, targets,
    closeReader,
    advance(ms) { time += ms; publisherTime += BigInt(ms) * 1_000_000n; },
    close: () => room.close(),
    emptyRoom() {
      time = 68_000;
      deadline();
    },
  };
}

test('FD6 acknowledges exact Seek before same-chunk clean Finish', { timeout: 5000 }, async t => {
  const r = await fd6Room(t);
  assert.equal(r.control('pause'), true);
  await turn();
  const pause = r.wire.at(-1);
  r.send(r.controlled(pause, { op: 'resume', playing: false, pts: 1000, cursorId: r.release.id }),
    r.row(pause, { event: 'control-refused', op: 'pause' }));
  await turn();
  assert.equal(r.observe().phase, 'playing');
  assert.equal(r.observe().control.failure, 'refused');

  assert.equal(r.control('seek', 0.8000001), true);
  await turn();
  const seek = r.wire.at(-1);
  assert.equal(seek.sample, 38_400);
  assert.equal(seek.pts, 800_000);
  const applied = { playing: true, pts: seek.pts, sample: seek.sample, cursorId: seek.id };
  r.send(r.controlled(seek, { ...applied, permitId: 'foreign' }),
    r.controlled(seek, { ...applied, sample: 1 }),
    r.finish(seek.id));
  await turn();
  assert.equal(r.observe().control.pending, 'seek');
  assert.deepEqual(r.terminalStates, []);
  r.send(r.controlled(seek, applied), r.finish(r.release.id), r.finish(seek.id, { domain: 'foreign' }),
    r.finish(seek.id), r.finish(seek.id));
  await turn();
  assert.deepEqual(r.acknowledged, [0.8]);
  assert.deepEqual(r.terminalStates, ['finished']);
  assert.equal(r.observe().phase, 'finished');
});

test('FD6 allows a slow Seek and retains the paused cursor when the next preparation times out', async t => {
  let localTime = 20_000;
  t.mock.method(performance, 'now', () => localTime);
  const r = await fd6Room(t);
  const request = async (action, position) => {
    assert.equal(r.control(action, position), true);
    await turn();
    const command = r.wire.at(-1);
    assert.equal(BigInt(command.expiryNs) - r.ns, action === 'seek' ? 8_000_000_000n : 3_000_000_000n);
    return command;
  };
  const pause = await request('pause');
  r.send(r.controlled(pause, { playing: false, pts: 500_000, cursorId: r.release.id }));
  await turn();
  const seek = await request('seek', 12);
  localTime += 7_999;
  r.send(r.controlled(seek, { playing: false, pts: seek.pts, sample: seek.sample, cursorId: seek.id }));
  await turn();
  assert.deepEqual(r.acknowledged, [12]);

  const refused = await request('seek', 25);
  localTime += 6_100;
  r.send(r.row(refused, { event: 'control-refused', op: 'seek' }));
  await turn();
  assert.equal(r.observe().phase, 'paused');
  assert.equal(r.observe().control.failure, 'refused');
  assert.equal(r.observe().control.position, 12);
  const resume = await request('play');
  r.send(r.controlled(resume, { playing: true, pts: seek.pts, cursorId: seek.id }));
  await turn();
  assert.equal(r.observe().phase, 'playing');
  assert.equal(r.observe().control.position, 12);
  assert.deepEqual(r.acknowledged, [12]);
});

test('FD6 a refused playing Seek restarts display time at the retained native cursor', async t => {
  const r = await fd6Room(t);
  r.advance(1_000);
  assert.equal(r.control('seek', 25), true);
  await turn();
  const seek = r.wire.at(-1);
  r.advance(6_100);
  const retained = { event: 'control-refused', op: 'seek', playing: true, pts: 1_020_000,
    cursorId: r.release.id, atNs: String(r.ns + 7_100_000_000n) };
  r.send(r.row(seek, { ...retained, cursorId: seek.id, pts: seek.pts }));
  await turn();
  assert.equal(r.observe().control.pending, 'seek');
  r.send(r.row(seek, retained));
  await turn();
  assert.equal(r.observe().phase, 'playing');
  assert.equal(r.observe().control.failure, 'refused');
  assert.equal(r.observe().displayPosition, 1.02);
  r.advance(500);
  assert.equal(r.observe('guest').displayPosition, 1.52);
  assert.deepEqual(r.acknowledged, []);
  r.send(r.finish(r.release.id, { atNs: String(BigInt(retained.atNs) - 1n) }));
  await turn();
  assert.equal(r.observe().phase, 'playing');
  r.send(r.finish(r.release.id, { atNs: String(r.ns + 7_600_000_000n) }));
  await turn();
  assert.deepEqual(r.terminalStates, ['finished']);
});

test('FD6 local receive deadline wins for applied, refused and failed replies', { timeout: 5000 }, async t => {
  let localTime = 20_000;
  t.mock.method(performance, 'now', () => localTime);
  for (const outcome of ['controlled', 'control-refused', 'control-failed']) {
    const r = await fd6Room(t);
    assert.equal(r.control('seek', 0.8), true);
    await turn();
    const seek = r.wire.at(-1);
    assert.equal(seek.op, 'seek');
    localTime += outcome === 'controlled' ? 8_000 : 8_001;
    const reply = outcome === 'controlled'
      ? r.controlled(seek, { playing: true, pts: seek.pts, sample: seek.sample, cursorId: seek.id })
      : r.row(seek, { event: outcome, op: 'seek' });
    // The local deadline passed without advancing real timers or the fake
    // publisher clock. In the applied case, the native emission was on time.
    r.send(reply, r.finish(seek.id));
    await turn();
    const state = r.observe();
    assert.equal(state.control.pending, undefined);
    assert.equal(state.control.failure, 'unconfirmed');
    assert.equal(state.control.position, 0);
    assert.deepEqual(r.acknowledged, []);
    assert.deepEqual(r.terminalStates, []);
    // A real failure on the opening cursor must still be recognizable. A
    // late Seek matcher that changed the cursor would discard this receipt.
    r.send(r.finish(r.release.id, { outcome: 'failed', reason: 'decoder' }));
    await turn();
    assert.deepEqual(r.terminalStates, ['failed']);
  }
});

test('FD6 interruption uses only the committed cursor and an in-order failure receipt', async t => {
  const saved = [];
  const r = await fd6Room(t, { interruptPlayback: (_path, position, _stoppedAt, decoder) => saved.push({ position, decoder }) });
  r.advance(100);
  assert.ok(r.control('seek', 5));
  await turn();
  const seek = r.wire.at(-1);
  const atNs = String(r.ns + 100_000_000n);
  r.send(r.controlled(seek, { playing: true, pts: seek.pts, sample: seek.sample, cursorId: seek.id, atNs }));
  await turn();
  assert.equal(r.observe().control.position, 5);
  const failure = { outcome: 'failed', reason: 'decoder', pts: 7_250_000 };
  r.send(r.finish(r.release.id, failure), r.finish(seek.id, { ...failure, atNs: String(r.ns) }));
  await turn();
  assert.deepEqual(saved, []);
  r.advance(2500);
  r.send(r.finish(seek.id, { ...failure, atNs: String(r.ns + 2_600_000_000n) }));
  await turn();
  assert.deepEqual(saved, [{ position: 7.25, decoder: true }]);
  assert.equal(r.observe().savedPosition, 7.25);
});

test('FD6 clean Finish rejects either missing lane and incoherent PCM samples', { timeout: 5000 }, async t => {
  const r = await fd6Room(t);
  r.send(r.finish(r.release.id, { videoFrames: 0 }),
    r.finish(r.release.id, { audioBlocks: 0, audioSamples: 0 }),
    r.finish(r.release.id, { audioSamples: 1439 }));
  await turn();
  assert.equal(r.observe().phase, 'playing');
  assert.deepEqual(r.terminalStates, []);
  r.send(r.finish(r.release.id));
  await turn();
  assert.deepEqual(r.terminalStates, ['finished']);
});

test('FD6 buffers one clean terminal until the Release pair qualifies', { timeout: 5000 }, async t => {
  const wire = fd6Transport({ replyToRelease: false });
  const qualification = Promise.withResolvers();
  let qualified = false;
  const source = () => true;
  source.settlement = () => qualified || qualification.promise;
  const supervisor = createDetachedOpeningOwner({
    sample: () => ({ domain: wire.domain, ns: wire.ns }), spawnChild: () => wire.child, sourceGuard: () => source,
    controlReplyFd: 6, nativeStartup: true, preReadyNeutral: true, playbackReceipts: true,
  });
  const generation = 1;
  const expiresAt = Number(wire.ns / 1_000_000n) + 500;
  const owner = supervisor.openGeneration({ roomId: 'room', attempt: 1, generation,
    startup: { epoch: 'revision', version: 0, expiresAt } });
  t.after(async () => {
    qualification.resolve(false);
    await owner.request({ op: 'retire', generation });
    await supervisor.close();
  });
  const delivered = [];
  void owner.playback.completion.then(receipt => delivered.push(receipt));
  const pending = owner.request({ op: 'release', generation, expiresAt, canRelease: () => true });
  const command = await wire.releaseWritten.promise;
  wire.send(wire.finish(command.id, { pts: 10 }), wire.acceptedPair(),
    wire.finish(command.id), wire.finish(command.id, { pts: 20 }));
  await turn();
  assert.deepEqual(delivered, []);
  qualified = true;
  qualification.resolve(true);
  assert.equal(openingAcceptedPair(owner, await pending), true);
  await turn();
  assert.deepEqual(delivered.map(receipt => [receipt.id, receipt.cursorId, receipt.pts]), [[command.id, command.id, 30_000_000]]);
});

test('FD6 distinguishes correlated failure from unconfirmed delivery', { timeout: 6000 }, async t => {
  for (const matched of [true, false]) {
    const r = await fd6Room(t);
    if (!matched) t.mock.timers.enable({ apis: ['setTimeout'] });
    assert.equal(r.control('seek', 5), true);
    await turn();
    const seek = r.wire.at(-1);
    r.send(r.row(seek, { event: 'control-failed', op: 'seek', incarnation: matched ? 'publisher' : 'foreign' }));
    if (!matched) {
      // A mismatched reply cannot settle the Seek before its own deadline.
      t.mock.timers.tick(7_999);
      await turn();
      assert.equal(r.observe().control.pending, 'seek');
      t.mock.timers.tick(1);
      await turn();
      t.mock.timers.reset();
      const state = r.observe();
      assert.equal(state.control.failure, 'unconfirmed');
      assert.equal(state.control.position, 0);
      r.send(r.controlled(seek, { playing: true, pts: seek.pts, sample: seek.sample, cursorId: seek.id }), r.finish(seek.id));
      await turn();
      assert.deepEqual(r.terminalStates, []);
    } else {
      await turn();
      assert.deepEqual(r.terminalStates, ['failed']);
    }
  }
});

test('FD6 empty stop saves only an exact Pause position after exact Retire', async t => {
  const r = await fd6Room(t);
  r.emptyRoom();
  await turn();
  const pause = r.wire.at(-1);
  assert.equal(pause.op, 'pause');
  r.send(r.controlled(pause, { playing: false, pts: 2_000_000, cursorId: r.release.id + 1 }));
  await turn();
  assert.equal(r.observe().phase, 'parking');
  assert.equal(r.wire.filter(command => command.op === 'retire').length, 0);
  r.send(r.controlled(pause, { playing: false, pts: 3_250_000, cursorId: r.release.id }));
  await turn();
  await r.publication.reconcileClose(true);
  await turn();
  assert.equal(r.observe().phase, 'parked');
  assert.equal(r.observe().savedPosition, 3.25);
  assert.equal(r.wire.filter(command => command.op === 'retire').length, 1);
});

test('FD6 positioned opening binds the saved source sample to the successor profile', async t => {
  const r = await fd6Room(t, { savedPosition: 3.25 });
  assert.deepEqual(r.targets, [{ sample: 156_000, pts: 3_250_000 }]);
  assert.equal(r.observe().control.position, 3.25);
  assert.equal(r.observe().savedPosition, undefined);
});

test('FD6 clean Finish retains an in-flight Seek on the retiring Publication', async t => {
  let seek;
  const r = await fd6Room(t, {
    onRetire(release, send, row) {
      send(row(release, { event: 'playback-terminal', outcome: 'finished', reason: 'clean-eof',
        cursorId: seek.id, pts: 30_000_000, atNs: '10000000000',
        videoFrames: 3, audioBlocks: 3, audioSamples: 1440 }));
    },
  });
  assert.equal(r.control('seek', 1), true);
  await turn();
  seek = r.wire.at(-1);
  r.emptyRoom();
  r.send(r.controlled(seek, { playing: true, pts: seek.pts, sample: seek.sample, cursorId: seek.id }));
  await turn();
  const pause = r.wire.at(-1);
  assert.equal(pause.op, 'pause');
  r.send(r.row(pause, { event: 'control-refused', op: 'pause' }));
  await turn();
  await r.publication.reconcileClose(true);
  await turn();
  assert.deepEqual(r.terminalStates, ['finished']);
  assert.equal(r.observe().savedPosition, undefined);
  assert.equal(r.wire.filter(command => command.op === 'retire').length, 1);
});

for (const exactRetire of [true, false]) {
  test('FD6 exit before buffered Finish requires an exact Retire, exact=' + exactRetire, async t => {
    const r = await fd6Room(t, {
      exitBeforeReceipts: true, exactRetire,
      onRetire(release, send, row) {
        send(row(release, { event: 'playback-terminal', outcome: 'finished', reason: 'clean-eof',
          cursorId: release.id, pts: 30_000_000, atNs: '10000000000',
          videoFrames: 3, audioBlocks: 3, audioSamples: 1440 }));
      },
    });
    r.emptyRoom();
    await turn();
    const pause = r.wire.at(-1);
    r.send(r.row(pause, { event: 'control-refused', op: 'pause' }));
    await turn();
    assert.equal(await r.publication.reconcileClose(true), exactRetire);
    await turn();
    assert.deepEqual(r.terminalStates, exactRetire ? ['finished'] : []);
    assert.deepEqual(r.parkedWrites, []);
    assert.equal(r.wire.filter(command => command.op === 'retire').length, 1);
  });
}

test('FD6 parks exactly once when cleanup confirms after all bounded retries', { timeout: 5000 }, async t => {
  const closeProfile = Promise.withResolvers();
  const tried = Promise.withResolvers();
  let retries = 0;
  const r = await fd6Room(t, {
    closeProfile: () => closeProfile.promise,
    onReconcile(result) {
      if (++retries !== 3) return;
      assert.equal(result, false);
      tried.resolve();
    },
  });
  try {
    r.emptyRoom();
    await turn();
    const pause = r.wire.at(-1);
    r.send(r.controlled(pause, { playing: false, pts: 3_250_000, cursorId: r.release.id }));
    await tried.promise;
    assert.deepEqual(r.parkedWrites, []);
  } finally {
    closeProfile.resolve(true);
  }
  await r.parkedSaved;
  assert.equal(r.observe().phase, 'parked');
  assert.deepEqual(r.parkedWrites.map(write => write.position), [3.25]);
  assert.equal(r.wire.filter(command => command.op === 'retire').length, 1);
});

test('FD6 late reader close completes an already confirmed native Retire', { timeout: 3000 }, async t => {
  const exhausted = Promise.withResolvers();
  let retries = 0;
  const r = await fd6Room(t, {
    deferReaderClose: true,
    onReconcile(result) {
      assert.equal(result, false);
      if (++retries === 3) exhausted.resolve();
    },
  });
  let wall = 1_000;
  t.mock.method(Date, 'now', () => wall);
  r.emptyRoom();
  await turn();
  const pause = r.wire.at(-1);
  r.send(r.controlled(pause, { playing: false, pts: 3_250_000, cursorId: r.release.id }));
  await exhausted.promise;
  await turn();
  assert.deepEqual(r.parkedWrites, []);
  assert.equal(r.publication.resourcesClosed(), false);
  wall += 10_000;
  r.closeReader();
  await r.parkedSaved;
  assert.equal(await r.close(), true);
  assert.deepEqual(r.parkedWrites, [{ position: 3.25, stoppedAt: 1_000 }]);
  assert.equal(r.wire.filter(command => command.op === 'retire').length, 1);
  assert.equal(retries, 3);
});

for (const invalid of ['position', 'time']) {
  test('FD6 exact closure with unusable stop ' + invalid + ' fails without saving', async t => {
    const r = await fd6Room(t);
    if (invalid === 'time') t.mock.method(Date, 'now', () => -1);
    r.emptyRoom();
    await turn();
    const pause = r.wire.at(-1);
    r.send(r.controlled(pause, {
      playing: false, pts: invalid === 'position' ? 30_000_000 : 3_250_000, cursorId: r.release.id,
    }));
    const closure = await r.publication.retirementConfirmed;
    assert.equal(closure.publication, r.publication.id);
    assert.deepEqual(r.terminalStates, ['failed']);
    assert.equal(await r.close(), true);
    assert.deepEqual(r.parkedWrites, []);
    assert.equal(r.wire.filter(command => command.op === 'retire').length, 1);
  });
}

test('FD6 End fences buffered receipts for an accepted pending operation', { timeout: 5000 }, async t => {
  const r = await fd6Room(t);
  assert.equal(r.control('seek', 1), true);
  await turn();
  const seek = r.wire.at(-1);
  assert.equal(r.control('end'), true);
  r.send(r.controlled(seek, { playing: true, pts: seek.pts, sample: seek.sample, cursorId: seek.id }), r.finish(seek.id));
  await turn();
  assert.deepEqual(r.acknowledged, []);
  assert.equal(r.observe().receiver, undefined);
  assert.equal(await r.publication.reconcileClose(), true);
  await turn();
  assert.deepEqual(r.terminalStates, ['ending', 'ended']);
});

for (const previouslyUnconfirmed of [false, true]) {
  test('FD6 cleanup retains custody across timeout after unconfirmed result ' + previouslyUnconfirmed, { timeout: 5000 }, async t => {
    const cleanup = Promise.withResolvers();
    let closes = 0;
    const r = await fd6Room(t, { closeProfile() {
      closes++;
      return closes === 1 && previouslyUnconfirmed ? false : cleanup.promise;
    } });
    try {
      assert.equal(r.control('end'), true);
      assert.equal(await r.publication.retire(), false);
      assert.deepEqual(await Promise.all([r.publication.reconcileClose(), r.publication.reconcileClose()]), [false, false]);
      assert.equal(r.publication.resourcesClosed(), false);
      assert.equal(closes, previouslyUnconfirmed ? 2 : 1);
      assert.equal(r.wire.filter(command => command.op === 'retire').length, 1);
    } finally {
      cleanup.resolve(true);
    }
    assert.equal(await r.publication.reconcileClose(), true);
    assert.equal(r.publication.resourcesClosed(), true);
  });
}

test('an opening-only transport never exposes FD6 playback controls', { timeout: 5000 }, async t => {
  const r = await fd6Room(t, { playbackReceipts: false });
  assert.equal(r.observe().control, undefined);
  assert.equal(r.control('pause'), false);
  assert.equal(r.wire.filter(command => command.op === 'pause').length, 0);
});

test('RTC signer cutoff stays typed when a permission wait has no peer track evidence', async t => {
  const r = await receivingRoom(t);
  const host = r.observe('host');
  assert.equal(r.report('host', host, 'permission-pending'), true);
  const [initial] = r.publications;
  initial.exact = false;

  r.advanceTo(initial.cutoff - 1);
  r.whenSigning(() => r.advanceTo(initial.cutoff));
  const expired = r.observe('guest');
  assert.equal(initial.bindStarted, initial.cutoff - 1);
  assert.equal(initial.lastRefusal.code, 'rtc-neutral-window-expired');
  assert.equal(expired.receiver, undefined);
  assert.deepEqual(expired.permissionSeats, ['host']);
  assert.equal(expired.retiring, true);
  assert.equal(expired.revision, host.revision);
  assert.deepEqual(expired.seats, { host: 'confirmed', guest: 'confirmed' });
  assert.deepEqual(initial.bound, ['host']);

  await turn();
  assert.equal(r.observe('guest').retiring, true);
  assert.equal(r.publications.length, 1);
  await turn();
  initial.exact = true;
  r.observe('guest');
  await turn();
  assert.deepEqual(r.observe('guest').permissionSeats, ['host']);
  assert.equal(r.publications.length, 1);
  assert.equal(r.room.command('host', 'host-seat', { action: 'allow', publication: host.publication, revision: host.revision }), true);
  await turn();
  const replacement = r.observe('guest');
  assert.equal(initial.retired, 1);
  assert.equal(replacement.phase, 'receiving');
  assert.notEqual(replacement.publication, host.publication);
  assert.equal(replacement.receiver.scope.generation, replacement.publication);
  assert.equal(r.report('host', host, 'permission-pending'), false);
  assert.equal(r.report('host', host, 'lost'), false);
});

for (const cause of ['credentials', 'source', 'provider']) {
  test('RTC ' + cause + ' failure at the cutoff stays distinct from a neutral permission wait', async t => {
    const r = await receivingRoom(t);
    const host = r.observe('host');
    assert.equal(r.report('host', host, 'permission-pending'), true);
    const [first] = r.publications;
    if (cause === 'source') await writeFile(r.source.path, 'changed private source');
    if (cause === 'credentials') r.shiftWall(credentialLifetimeMs);
    if (cause === 'provider') {
      const { AccessToken2 } = createRequire(import.meta.url)('agora-token/src/AccessToken2');
      t.mock.method(AccessToken2.prototype, 'build', () => {
        r.advanceTo(first.cutoff);
        throw new Error('Synthetic provider token failure');
      });
    } else r.advanceTo(first.cutoff - 1);
    const expectedCode = { credentials: 'rtc-credentials-expired', source: 'rtc-source-changed' }[cause];
    assert.equal(r.observe('guest').failure, 'unavailable');
    assert.equal(first.lastRefusal.code, expectedCode);
    if (cause === 'provider') assert.match(first.lastRefusal.message, /Synthetic provider token failure/);
    await turn();
    assert.equal(r.observe('guest').failure, 'unavailable');
    assert.equal(r.publications.length, 1);
  });
}

for (const cause of ['missing peer tracks', 'pre-cutoff track loss', 'late track loss', 'native transport loss']) {
  test('RTC ' + cause + ' requires an explicit retry after the cutoff', async t => {
    const r = await receivingRoom(t);
    const guest = r.observe('guest');
    assert.ok(guest.receiver);
    const [first] = r.publications;
    assert.equal(r.report('guest', guest, 'media-pending'), true);
    const host = r.observe('host');
    assert.ok(host.receiver);
    if (cause !== 'missing peer tracks') assert.equal(r.report('host', host, 'ready'), true);
    r.advanceTo(cause.includes('track loss') ? first.cutoff - 1 : first.cutoff);
    if (cause === 'late track loss') {
      const wrongProof = { ...guest, receiver: { ...guest.receiver, proof: 'other-proof' } };
      assert.equal(r.report('guest', wrongProof, 'lost'), false);
      assert.equal(r.report('guest', guest, 'lost'), true);
    } else if (cause === 'pre-cutoff track loss') assert.equal(r.report('guest', guest, 'lost'), true);
    else if (cause === 'native transport loss') first.loseTransport();
    else r.fireDeadline();
    if (cause === 'pre-cutoff track loss') r.advanceTo(first.cutoff);
    await turn();
    for (let i = 0; i < 3; i++) assert.equal(r.observe('guest').failure, 'unavailable');
    assert.deepEqual(r.observe('host').seats, { host: 'confirmed', guest: 'confirmed' });
    assert.equal(first.retired, 1);
    assert.equal(r.publications.length, 1);
    assert.equal(r.room.command('host', 'host-seat', { action: 'confirm', revision: guest.revision }), true);
    assert.equal(r.publications.length, 2);
  });
}

for (const dispatched of [false, true]) {
  test('RTC cutoff while Release is pending respects the write fence, dispatched=' + dispatched, async t => {
    const r = await receivingRoom(t);
    const host = r.observe('host');
    const guest = r.observe('guest');
    const [first] = r.publications;
    const gate = dispatched ? 'afterWrite' : 'beforeWrite';
    first[gate] = Promise.withResolvers();
    assert.equal(r.report('guest', guest, 'permission-pending'), true);
    assert.equal(r.report('host', host, 'ready'), true);
    assert.equal(r.report('guest', guest, 'gesture-ready'), true);
    await turn();
    r.advanceTo(first.cutoff);
    r.fireDeadline();
    first[gate].resolve();
    await turn();
    assert.equal(first.writes, Number(dispatched));
    assert.equal(first.retired, 1);
    assert.equal(r.observe('guest').error.code, dispatched ? 'dispatch-uncertain' : 'opening-timeout');
    assert.equal(r.publications.length, 1);
  });
}

test('RTC signer distinguishes a stale seat, an expired dispatched opening, and released media', async t => {
  const { media, publications, source, advanceTo } = await mediaFixture(t);
  function prepare() {
    const publication = media.prepare({
      roomId: 'synthetic-room', attempt: 1, revision: 'revision', source,
      isCurrent: () => true, onLoss() {},
    });
    t.after(() => publication.retire());
    return publication;
  }

  const pending = prepare();
  const [first] = publications;
  await pending.prepared;
  first.afterWrite = Promise.withResolvers();
  const release = pending.release(() => true, () => true);
  await turn();
  assert.equal(first.writes, 1);
  advanceTo(first.cutoff);
  assert.throws(() => pending.bind('guest', () => false), { code: 'rtc-stale-authority' });
  assert.throws(() => pending.bind('guest', () => true), { code: 'rtc-release-dispatched' });
  first.afterWrite.resolve();
  assert.equal(await release, false);

  const healthy = prepare();
  await healthy.prepared;
  assert.equal(await healthy.release(() => true, () => true), true);
  advanceTo(publications[1].cutoff);
  assert.equal(healthy.bind('guest', () => true).scope.generation, healthy.id);
});

test('Resume display includes the part of an audio gap already played before the pair receipt', async t => {
  const r = await receivingRoom(t, true);
  const publication = r.publications[0];
  publication.afterWrite = Promise.withResolvers();
  publication.openingGapUs = 43_125;
  for (const role of ['host', 'guest']) assert.ok(r.report(role, r.observe(role), 'ready'));
  await turn();
  assert.equal(publication.writes, 1);
  assert.equal(r.observe('host').displayPosition, undefined);
  r.advanceTo(r.now() + 50);
  publication.afterWrite.resolve();
  await turn();
  assert.ok(Math.abs(r.observe('host').displayPosition - 254.059813) < 1e-6);
});

for (const resume of [false, true]) {
  const operation = resume ? 'Resume' : 'First playback';
  for (const live of [true, false]) {
    test(operation + ' waits for a gesture with a ' + (live ? 'live' : 'retired') + ' receiver', async t => {
      const r = await receivingRoom(t, resume);
      const guest = r.observe('guest');
      r.advanceTo(18_000);
      assert.ok(r.report('host', r.observe('host'), 'ready'));
      assert.ok(r.report('guest', guest, 'permission-pending'));
      assert.deepEqual(r.observe('host').permissionSeats, ['guest']);
      assert.equal(r.report('guest', guest, 'ready'), false);
      if (live) {
        assert.ok(r.report('guest', guest, 'gesture-ready'));
      } else {
        r.advanceTo(23_000);
        r.fireDeadline();
        await turn();
        assert.deepEqual(r.observe('guest').permissionSeats, ['guest']);
        assert.equal(r.publications.length, 1);
        assert.equal(r.publications[0].retired, 1);
        assert.ok(r.room.command('guest', 'guest-seat', { action: 'allow', publication: guest.publication, revision: guest.revision }));
        await turn();
        assert.equal(r.publications[1].cutoff, 33_000);
        assert.ok(r.report('host', r.observe('host'), 'ready'));
        assert.equal(r.publications[1].writes, 0);
        assert.ok(r.report('guest', r.observe('guest'), 'ready'));
      }
      await turn();
      assert.equal(r.publications.reduce((starts, p) => starts + p.writes, 0), 1);
    });
  }
  test(operation + ' retries one transient failure inside the original grant', async t => {
    const r = await receivingRoom(t, resume);
    const first = r.observe('guest');
    r.advanceTo(13_000);
    assert.ok(r.report('guest', first, 'connection-interrupted'));
    assert.ok(r.observe('host').reconnecting);
    await turn();
    assert.equal(r.publications.length, 2);
    assert.equal(r.publications[0].retired, 1);
    assert.equal(r.publications[1].cutoff, 20_000);
    assert.equal(r.report('guest', first, 'ready'), false);
    assert.ok(r.report('guest', r.observe('guest'), 'connection-interrupted'));
    await turn();
    assert.ok(r.observe('host').error);
    assert.equal(r.publications.length, 2);
    if (resume) assert.equal(r.observe('host').savedPosition, 254.016688);
  });
}

for (const phase of ['playing', 'paused']) {
  test('released ' + phase + ' Room renews authorized UIDs across grant expiry', async t => {
    const f = await mediaFixture(t, true);
    const { AccessToken2, ServiceRtc } = createRequire(import.meta.url)('agora-token/src/AccessToken2');
    const seats = { host: 'h', guest: 'g' };
    const terminal = Promise.withResolvers(), finish = Promise.withResolvers();
    let position = 0, seek;
    const room = createRoomOpening('long-room', {
      media: { prepare(args) {
        const publication = f.media.prepare(args);
        f.publications[0].controls = { completion: finish.promise,
          async execute(operation) {
            if (operation.action === 'pause') position = 9;
            if (operation.action === 'seek') { position = operation.position; seek = operation; }
            return { operation, outcome: 'applied', playing: operation.playing, position };
          } };
        return publication;
      } },
      room: () => ({ attempt: 1, status: 'ready', duration: 100000 }), source: () => f.source,
      seatCurrent: (role, seat) => seats[role] === seat, saveTerminal: terminal.resolve,
    });
    t.after(() => room.close());
    const view = role => room.observe(role, seats[role]);
    for (const role of ['host', 'guest']) room.command(role, seats[role], { action: 'confirm', revision: view(role).revision });
    await turn();
    const claim = role => {
      const state = view(role);
      return { revision: state.revision, publication: state.publication, proof: state.receiver.proof };
    };
    for (const role of ['host', 'guest']) room.command(role, seats[role], { action: 'ready', ...claim(role) });
    await turn();
    const control = async (action, target) => {
      const state = view('host');
      assert.equal(room.control('host', seats.host, { action, position: target, publication: state.publication,
        controlRevision: state.control.revision, commandId: randomUUID() }), true);
      await turn();
    };
    if (phase === 'paused') await control('pause');
    f.advanceTo(10_000 + credentialLifetimeMs / 2);
    await f.fireDeadline();
    assert.equal(f.renewals.length, 1);
    const readToken = serialized => {
      const token = new AccessToken2();
      assert.ok(token.from_string(serialized));
      assert.equal(token.verifySignature('1'.repeat(32)), true);
      return token;
    };
    const publisher = readToken(f.renewals[0]);
    assert.ok(publisher.services[0].__privileges[ServiceRtc.kPrivilegePublishVideoStream]);
    f.advanceTo(10_000 + credentialLifetimeMs + 1000);
    assert.equal(view('host').phase, phase);
    if (phase === 'paused') assert.equal(view('guest').control.position, 9);
    for (const role of ['host', 'guest']) {
      const original = view(role).receiver.audience;
      const token = readToken(room.renew(role, seats[role], claim(role)));
      assert.equal(token.services[0].__channel_name.toString(), original.channel);
      assert.equal(token.services[0].__uid.toString(), String(original.uid));
      assert.equal(token.services[0].__privileges[ServiceRtc.kPrivilegePublishVideoStream], undefined);
      assert.ok(token.issueTs >= readToken(original.token).issueTs + 86400);
    }
    const previous = claim('guest');
    seats.guest = 'replacement';
    assert.equal(room.renew('guest', 'g', previous), undefined);
    assert.equal(room.renew('guest', seats.guest, previous), undefined);
    assert.notEqual(view('guest').receiver.proof, previous.proof);
    assert.equal(room.renew('guest', seats.guest, previous), undefined);
    if (phase === 'paused') await control('play');
    await control('seek', 99999.5);
    assert.equal(view('guest').control.position, 99999.5);
    finish.resolve({ publication: view('host').publication, outcome: 'finished', position: 100000, seek });
    assert.equal(await terminal.promise, 'finished');
  });
}

test('a refused publisher renewal keeps the old grant until a successful retry', async t => {
  const f = await mediaFixture(t, true);
  const failures = [];
  const pub = f.media.prepare({ roomId: 'renewal', attempt: 1, revision: 'revision', source: f.source,
    isCurrent: () => true, onLoss: error => failures.push(error) });
  t.after(() => pub.retire());
  await pub.prepared;
  assert.equal(await pub.release(() => true, () => true), true);
  f.advanceTo(10_000 + credentialLifetimeMs / 2);
  f.replies.push(0);
  await f.fireDeadline();
  assert.equal(failures.length, 0);
  assert.equal(pub.renewalFailed, true);
  assert.equal(pub.retryRenewal(), true);
  await turn();
  assert.equal(pub.renewalFailed, false);
  assert.equal(f.renewals.length, 2);
});

test('a delayed renewal receipt preserves playback and can confirm only its original grant', async t => {
  const f = await mediaFixture(t, true);
  const failures = [];
  const pub = f.media.prepare({ roomId: 'late', attempt: 1, revision: 'revision', source: f.source,
    isCurrent: () => true, onLoss: error => failures.push(error) });
  t.after(() => pub.retire());
  await pub.prepared;
  assert.ok(await pub.release(() => true, () => true));
  f.advanceTo(10_000 + credentialLifetimeMs / 2);
  const ack = Promise.withResolvers();
  f.replies.push(ack.promise);
  await f.fireDeadline();
  assert.deepEqual(failures, []);
  assert.equal(pub.renewalFailed, true);
  f.advanceTo(10_000 + credentialLifetimeMs - 1000);
  ack.resolve(1);
  await turn();
  f.advanceTo(10_000 + credentialLifetimeMs);
  assert.equal(pub.retryRenewal(), true);
  await turn();
  assert.equal(f.renewals.length, 1);
  assert.equal([...f.deadlines.values()][0], credentialLifetimeMs / 4);
  assert.equal(pub.renewalFailed, false);
  f.advanceTo(10_000 + credentialLifetimeMs + 1);
  assert.ok(pub.bind('guest', () => true).audience.token);
});

for (const returnsBeforeCutoff of [true, false]) {
  test('a hidden Ready seat returns ' + (returnsBeforeCutoff ? 'before' : 'after') + ' the cutoff', async t => {
    const r = await receivingRoom(t);
    const host = r.observe('host'), guest = r.observe('guest');
    const visibility = (action, sequence) => r.room.command('host', 'host-seat', { action, revision: host.revision, sequence });
    r.advanceTo(18_000);
    assert.ok(r.report('host', host, 'ready'));
    assert.ok(visibility('hidden', 1));
    assert.equal(r.report('guest', guest, 'ready'), false);
    assert.deepEqual(r.observe('guest').hiddenSeats, ['host']);
    await turn();
    assert.equal(r.publications[0].retired, 1);
    r.advanceTo(returnsBeforeCutoff ? 19_000 : 24_000);
    assert.ok(visibility('visible', 2));
    assert.equal(visibility('hidden', 1), false);
    await turn();
    const fresh = r.observe('host');
    assert.equal(r.publications[1].cutoff, returnsBeforeCutoff ? 29_000 : 34_000);
    assert.notEqual(fresh.publication, host.publication);
    assert.equal(r.report('host', host, 'ready'), false);
    assert.equal(r.report('guest', r.observe('guest'), 'ready'), true);
    assert.equal(r.publications[1].writes, 0);
    assert.equal(r.room.command('host', 'host-seat', { action: 'ready', revision: fresh.revision,
      publication: fresh.publication, proof: fresh.receiver.proof, sequence: 3 }), true);
    await turn();
    assert.equal(r.publications[1].writes, 1);
  });
}

test('two current receivers waiting on media time out without starting a second grant', async t => {
  const r = await receivingRoom(t);
  for (const role of ['host', 'guest']) assert.ok(r.report(role, r.observe(role), 'media-pending'));
  r.advanceTo(20_000);
  r.fireDeadline();
  await turn();
  assert.equal(r.publications[0].writes, 0);
  assert.equal(r.publications[0].retired, 1);
  assert.equal(r.observe('host').error.code, 'opening-timeout');
  assert.equal(r.publications.length, 1);
});

test('a visible report arriving ahead of its hidden report still withdraws the old Ready', async t => {
  const r = await receivingRoom(t);
  const first = r.observe('host');
  const visibility = (action, sequence) => r.room.command('host', 'host-seat', {
    action, sequence, revision: first.revision,
  });
  assert.ok(visibility('hidden', 1));
  r.advanceTo(11_500);
  assert.ok(visibility('visible', 2));
  await turn();
  const host = r.observe('host'), guest = r.observe('guest');
  assert.ok(r.room.command('host', 'host-seat', { action: 'ready', revision: host.revision,
    publication: host.publication, proof: host.receiver.proof, sequence: 3 }));
  r.advanceTo(17_500);
  assert.ok(visibility('visible', 5));
  assert.equal(visibility('hidden', 4), false);
  assert.equal(r.report('guest', guest, 'ready'), false);
  await turn();
  const fresh = r.observe('host');
  assert.equal(r.publications.at(-1).cutoff, 27_500);
  assert.equal(r.publications[1].writes, 0);
  assert.ok(visibility('visible', 5));
  assert.equal(fresh.seats.host, 'confirmed');
  assert.ok(r.report('guest', r.observe('guest'), 'ready'));
  assert.ok(r.room.command('host', 'host-seat', { action: 'ready', revision: fresh.revision,
    publication: fresh.publication, proof: fresh.receiver.proof, sequence: 6 }));
  await turn();
  assert.equal(r.publications[2].writes, 1);
});

for (const action of ['hidden', 'media-pending']) {
  test(action + ' arriving before dispatch fences both Ready reports and the pending write', async t => {
    const r = await receivingRoom(t);
    const host = r.observe('host'), guest = r.observe('guest');
    const first = r.publications[0];
    first.beforeWrite = Promise.withResolvers();
    assert.equal(r.report('host', host, 'ready'), true);
    assert.equal(r.report('guest', guest, 'ready'), true);
    await turn();
    assert.equal(r.room.command('host', 'host-seat', { action, sequence: 1, revision: host.revision,
      publication: host.publication, proof: host.receiver.proof }), true);
    first.beforeWrite.resolve();
    await turn();
    assert.equal(first.writes, 0);
    assert.equal(r.report('guest', guest, 'ready'), false);
    assert.equal(first.retired, 1);
    if (action === 'media-pending') {
      for (const role of ['host', 'guest']) assert.ok(r.observe(role).error);
      assert.equal(r.publications.length, 1);
    }
  });
}

for (const resume of [false, true]) {
  test((resume ? 'Resume' : 'First playback') + ' can dispatch at 9999 ms after source preparation', async t => {
    const f = await mediaFixture(t);
    f.source.duration = 686;
    let time = 10_000;
    const admitted = Promise.withResolvers();
    const room = createRoomOpening('synthetic', {
      room: () => ({ attempt: 1, status: 'ready', duration: 686 }), source: () => admitted.promise,
      monotonic: () => time, now: () => time, seatCurrent: (role, seat) => role === seat,
      parkedRoom: resume ? { position: 254.016688, stoppedAt: 0 } : undefined, clearParked() {},
      media: f.media,
    });
    t.after(() => room.close());
    const command = (role, action) => {
      const view = room.observe(role, role);
      return room.command(role, role, { action, revision: view.revision, publication: view.publication, proof: view.receiver?.proof });
    };
    command('host', resume ? 'resume' : 'confirm');
    command('guest', 'confirm');
    f.advanceTo(time += 3000);
    admitted.resolve(f.source);
    await turn();
    assert.equal(f.publications[0].cutoff, 20_000);
    f.advanceTo(time = 19_999);
    assert.ok(command('host', 'ready'));
    assert.ok(command('guest', 'ready'));
    await turn();
    assert.equal(f.publications[0].writes, 1);
  });
}

for (const resume of [false, true]) {
  test((resume ? 'Resume' : 'First playback') + ' takeover after dispatch cannot rearm', async t => {
    const seats = { host: 'host-seat', guest: 'guest-seat' };
    const r = await receivingRoom(t, resume, seats);
    const [pub] = r.publications;
    pub.afterWrite = Promise.withResolvers();
    for (const role of ['host', 'guest']) assert.ok(r.report(role, r.observe(role), 'ready'));
    await turn();
    assert.equal(pub.writes, 1);
    seats.guest = 'replacement';
    const view = r.room.observe('guest', seats.guest);
    pub.afterWrite.resolve();
    await turn();
    assert.equal(view.error.code, 'dispatch-uncertain');
    assert.equal(view.phase, 'failed');
    assert.equal(r.room.command('guest', seats.guest, { action: 'confirm', revision: view.revision }), false);
    assert.equal(r.publications.length, 1);
  });
}

test('losing tracks withdraws the permission wait before the original deadline', async t => {
  const r = await receivingRoom(t);
  const guest = r.observe('guest');
  r.advanceTo(18_000);
  assert.ok(r.report('guest', guest, 'permission-pending'));
  r.advanceTo(18_200);
  assert.ok(r.report('guest', guest, 'media-pending'));
  assert.deepEqual(r.observe('host').permissionSeats, []);
  r.advanceTo(20_000);
  r.fireDeadline();
  await turn();
  assert.equal(r.observe('host').error.code, 'opening-timeout');
  assert.equal(r.publications.length, 1);
});

test('both seats see an in-place receiver reconnection until fresh track readiness', async t => {
  const r = await receivingRoom(t);
  const guest = r.observe('guest');
  assert.ok(r.report('guest', guest, 'connection-pending'));
  assert.ok(r.report('guest', guest, 'media-pending'));
  for (const role of ['host', 'guest']) assert.ok(r.observe(role).reconnecting);
  assert.ok(r.report('guest', guest, 'ready'));
  for (const role of ['host', 'guest']) assert.equal(r.observe(role).reconnecting, false);
  assert.equal(r.publications.length, 1);
  assert.equal(r.publications[0].writes, 0);
});

test('RTC reconnection before the Release write uses the one remaining retry', async t => {
  const r = await receivingRoom(t);
  const host = r.observe('host'), guest = r.observe('guest');
  const first = r.publications[0];
  first.beforeWrite = Promise.withResolvers();
  assert.ok(r.report('host', host, 'ready'));
  assert.ok(r.report('guest', guest, 'ready'));
  await turn();
  r.advanceTo(13_000);
  assert.ok(r.report('guest', guest, 'connection-pending'));
  first.beforeWrite.resolve();
  await turn();
  const replacement = r.observe('host');
  assert.equal(first.writes, 0);
  assert.equal(first.retired, 1);
  assert.ok(replacement.reconnecting);
  assert.equal(r.publications.length, 2);
  assert.equal(r.publications[1].cutoff, first.cutoff);
  assert.ok(r.report('host', replacement, 'connection-interrupted'));
  await turn();
  assert.ok(r.observe('host').error);
  assert.equal(r.publications.length, 2);
});

test('FD6 holds both displays and resumes the current cursor without authorizing a save', async t => {
  const r = await fd6Room(t);
  const clock = (holding, pts, ms, cursorId = r.release.id) => r.row(r.release, {
    event: 'playback-clock', holding, cursorId, pts, atNs: String(r.ns + BigInt(ms) * 1_000_000n),
  });
  r.advance(1_000);
  r.send(clock(true, 950_000, 1_000));
  await turn();
  r.advance(3_000);
  for (const role of ['host', 'guest']) {
    assert.equal(r.observe(role).displayPosition, 0.95);
    assert.equal(r.observe(role).control.position, 0);
  }
  r.send(clock(false, 950_000, 4_000));
  await turn();
  r.advance(500);
  r.send(clock(true, 300_000, 3_900), clock(true, 750_000, 4_500, r.release.id + 1));
  await turn();
  assert.equal(r.observe().displayPosition, 1.45);
  assert.equal(r.control('pause'), true);
  await turn();
  const pause = r.wire.at(-1);
  r.send(r.controlled(pause, { playing: false, pts: 1_460_000, cursorId: r.release.id,
    atNs: String(r.ns + 4_500_000_000n) }));
  await turn();
  r.advance(9_000);
  assert.equal(r.observe().displayPosition, 1.46);
  assert.deepEqual(r.parkedWrites, []);
});

test('a refused Seek preserves the hold and only the stall terminal supplies a recovery position', async t => {
  const saved = [];
  const r = await fd6Room(t, { interruptPlayback: (_path, position, _stoppedAt, decoder) => saved.push({ position, decoder }) });
  const cursorId = r.release.id;
  const at = ms => String(r.ns + BigInt(ms) * 1_000_000n);
  r.advance(1_000);
  r.send(r.row(r.release, { event: 'playback-clock', cursorId, pts: 950_000, holding: true, atNs: at(1_000) }));
  await turn();
  assert.ok(r.control('seek', 20));
  await turn();
  r.advance(2_000);
  r.send(r.row(r.wire.at(-1), { event: 'control-refused', op: 'seek', cursorId,
    playing: true, holding: true, pts: 950_000, atNs: at(3_000) }));
  await turn();
  r.advance(5_950);
  assert.equal(r.observe('guest').displayPosition, 0.95);
  assert.deepEqual(saved, []);
  const failure = r.finish(cursorId, { outcome: 'failed', reason: 'pacer-or-sender', pts: 960_000, atNs: at(8_950) });
  r.send(failure, failure);
  await turn();
  assert.deepEqual(saved, [{ position: 0.96, decoder: false }]);
  assert.equal(r.observe().savedPosition, 0.96);
});
