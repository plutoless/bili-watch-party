import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import test from 'node:test';
import { configuredAgoraRtc, credentialLifetimeMs } from '../src/agora-rtc.js';
import { openingWindowMs } from '../src/opening-clock.js';
import { createRoomOpening } from '../src/room-opening.js';
import { createRtcMedia } from '../src/rtc-media.js';

async function temporaryDirectory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bili-rtc-timing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('RTC credentials reserve the full admitted duration after profile preparation', async t => {
  const inputDir = await temporaryDirectory(t);
  const certificate = '1'.repeat(32);
  const { AccessToken2 } = createRequire(import.meta.url)('agora-token/src/AccessToken2');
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

  function signedExpiry(serialized) {
    const token = new AccessToken2();
    assert.equal(Boolean(token.from_string(serialized)), true);
    assert.equal(token.verifySignature(certificate), true);
    assert.equal(token.issueTs, Math.floor(wall / 1000));
    const expiry = (token.issueTs + token.expire) * 1000;
    for (const duration of Object.values(token.services[0].__privileges)) {
      assert.equal((token.issueTs + duration) * 1000, expiry);
    }
    return expiry;
  }

  const publisherExpiry = signedExpiry(publisherInput.token);
  assert.equal(publisherExpiry, 1_800_000_905_000);
  advance(openingWindowMs - 1);
  const host = owner.audience('host');
  assert.equal(host.channel, publisherInput.channel);
  assert.equal(signedExpiry(host.token), publisherExpiry);
  assert.ok(publisherExpiry >= wall + maximumDurationMs);
  wall -= 2000;
  const guest = owner.audience('visitor');
  assert.notEqual(guest.uid, host.uid);
  assert.equal(signedExpiry(guest.token), publisherExpiry - 2000);
  monotonic = launchedMonotonic + credentialLifetimeMs;
  assert.equal(owner.credentialsCurrent(), false);
  assert.throws(() => owner.audience('visitor'), /no longer current/);
});


async function mediaFixture(t) {
  const inputDir = await temporaryDirectory(t);
  const path = join(inputDir, 'source');
  await writeFile(path, 'synthetic private source');
  let now = 10_000;
  let wallShift = 0;
  let atSigning;
  const deadlines = new Set();
  const publications = [];
  const rtc = configuredAgoraRtc({
    BILI_RTC_RUNTIME: 'owned', AGORA_APP_ID: '0'.repeat(32), AGORA_APP_CERTIFICATE: '1'.repeat(32),
  }, {
    clockNow: () => now,
    acquirePublisher: () => ({ publisherVideo: { width: 852, height: 480 }, launchPublisher() {} }),
  }, { wallNow() {
    const next = atSigning;
    atSigning = undefined;
    next?.();
    return 1_800_000_000_000 + now + wallShift;
  } });
  const media = createRtcMedia(rtc, {
    schedule(callback) {
      deadlines.add(callback);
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
          credentialsCurrent: owner.credentialsCurrent,
          bind(role, seatCurrent) {
            publication.bindStarted = now;
            try {
              const audience = owner.audience(role, seatCurrent);
              publication.bound.push(role);
              return { scope, proof: role + '-proof', audience };
            } catch (error) {
              publication.lastRefusal = error;
              throw error;
            }
          },
          verify(role, binding, proof) { return binding.proof === proof && proof === role + '-proof'; },
          async release(grant) {
            await publication.beforeWrite?.promise;
            if (!grant.dispatch()) return;
            publication.writes++;
            await publication.afterWrite?.promise;
            return { scope };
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
    media, publications, source: { path, duration: 30 },
    advanceTo(value) { now = value; },
    shiftWall(value) { wallShift = value; },
    whenSigning(callback) { atSigning = callback; },
    fireDeadline() {
      assert.equal(deadlines.size, 1);
      const [callback] = deadlines;
      deadlines.delete(callback);
      callback();
    },
  };
}

async function receivingRoom(t) {
  const fixture = await mediaFixture(t);
  const room = createRoomOpening('synthetic-room', {
    media: fixture.media, room: () => ({ attempt: 1, status: 'ready', duration: 30 }),
    source: () => fixture.source, guestEligible: () => true,
    seatCurrent: (role, seat) => seat === role + '-seat',
  });
  t.after(() => room.close());
  const observe = role => room.observe(role, role + '-seat');
  const first = observe('host');
  for (const role of ['host', 'guest']) {
    assert.equal(room.command(role, role + '-seat', { action: 'confirm', revision: first.revision }), true);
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
  assert.equal(expired.failure, 'unavailable');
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
  assert.equal(r.observe('guest').failure, 'unavailable');
  assert.equal(r.publications.length, 1);
  assert.equal(r.room.command('guest', 'guest-seat', { action: 'confirm', revision: host.revision }), true);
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
    } else r.advanceTo(first.cutoff);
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
    assert.equal(r.report('guest', guest, 'permission-pending'), true);
    const host = r.observe('host');
    assert.ok(host.receiver);
    if (cause !== 'missing peer tracks') assert.equal(r.report('host', host, 'ready'), true);
    r.advanceTo(cause === 'pre-cutoff track loss' ? first.cutoff - 1 : first.cutoff);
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
    assert.equal(r.report('guest', guest, 'ready'), true);
    await turn();
    r.advanceTo(first.cutoff);
    r.fireDeadline();
    first[gate].resolve();
    await turn();
    assert.equal(first.writes, Number(dispatched));
    assert.equal(first.retired, 1);
    assert.equal(r.observe('guest').failure, 'unavailable');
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

test('RTC timer rollover requires track evidence from both current receivers', async t => {
  const r = await receivingRoom(t);
  const guest = r.observe('guest');
  assert.equal(r.report('guest', guest, 'permission-pending'), true);
  assert.equal(r.report('host', r.observe('host'), 'ready'), true);
  r.advanceTo(r.publications[0].cutoff);
  r.fireDeadline();
  await turn();
  assert.equal(r.observe('guest').phase, 'preparing');
  await turn();
  const replacement = r.observe('guest');
  assert.equal(replacement.phase, 'receiving');
  assert.equal(r.report('guest', replacement, 'permission-pending'), true);
  r.advanceTo(r.publications[1].cutoff);
  r.fireDeadline();
  await turn();
  assert.equal(r.observe('guest').failure, 'unavailable');
  assert.equal(r.publications.length, 2);
});
