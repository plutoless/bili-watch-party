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
  const path = join(await temporaryDirectory(t), 'source');
  await writeFile(path, 'synthetic private source');
  let now = 10_000;
  const publications = [];
  const rtc = createRtcMedia({ clockNow: () => now }, {
    publisher: {
      prepare(scope, _signal, authority) {
        const cutoff = authority.startupWindow();
        const publication = {
          cutoff, credentials: true, bound: [], retired: 0,
          prepared: Promise.resolve(),
          credentialsCurrent: () => publication.credentials,
          bind(role) {
            if (publication.providerError) throw publication.providerError;
            publication.bound.push(role);
            return { scope, proof: role + '-proof' };
          },
          verify(role, binding, proof) { return binding.proof === proof && proof === role + '-proof'; },
          release(grant) {
            if (!grant.dispatch()) return;
            return publication.receipt?.promise ?? { scope };
          },
          retire() { publication.retired++; return true; },
          resourcesClosed: () => publication.retired > 0,
          reconcileClose: () => publication.retired > 0,
        };
        publications.push(publication);
        return publication;
      },
    },
  });
  return { rtc, publications, advanceTo(value) { now = value; }, source: { path, duration: 30 } };
}

async function receivingRoom(t) {
  const fixture = await mediaFixture(t);
  const room = createRoomOpening('synthetic-room', {
    media: fixture.rtc, room: () => ({ attempt: 1, status: 'ready', duration: 30 }),
    source: () => fixture.source, guestEligible: () => true,
    seatCurrent: (role, seat) => seat === role + '-seat',
  });
  t.after(() => room.close());
  const first = room.observe('host', 'host-seat');
  for (const role of ['host', 'guest']) {
    assert.equal(room.command(role, role + '-seat', { action: 'confirm', revision: first.revision }), true);
  }
  await turn();
  return { ...fixture, room };
}

test('RTC binding at the BOOTTIME cutoff reopens only after exact retirement', async t => {
  const { room, publications, advanceTo } = await receivingRoom(t);
  const host = room.observe('host', 'host-seat');
  assert.equal(host.phase, 'receiving');
  assert.equal(room.command('host', 'host-seat', {
    action: 'ready', revision: host.revision, publication: host.publication, proof: host.receiver.proof,
  }), true);
  const [initial] = publications;

  // The fake BOOTTIME crosses the exclusive boundary inside this turn.
  // The real JavaScript timer has had no opportunity to deliver the timeout.
  advanceTo(initial.cutoff);
  const expired = room.observe('guest', 'guest-seat');
  assert.equal(expired.receiver, undefined);
  assert.equal(expired.failure, 'window');
  assert.equal(expired.retiring, true);
  assert.equal(expired.revision, host.revision);
  assert.deepEqual(expired.seats, { host: 'confirmed', guest: 'confirmed' });
  assert.deepEqual(initial.bound, ['host']);
  assert.equal(publications.length, 1);

  await turn();
  room.observe('guest', 'guest-seat');
  await turn();
  const replacement = room.observe('guest', 'guest-seat');
  assert.equal(initial.retired, 1);
  assert.equal(replacement.phase, 'receiving');
  assert.notEqual(replacement.publication, host.publication);
  assert.equal(replacement.receiver.scope.generation, replacement.publication);
  assert.deepEqual(replacement.seats, { host: 'confirmed', guest: 'confirmed' });
});

for (const cause of ['credentials', 'provider', 'browser']) {
  test('RTC ' + cause + ' failure does not automatically reopen the publication', async t => {
    const { room, publications, advanceTo } = await receivingRoom(t);
    const [first] = publications;
    if (cause === 'browser') {
      const host = room.observe('host', 'host-seat');
      assert.equal(room.command('host', 'host-seat', {
        action: 'lost', revision: host.revision, publication: host.publication, proof: host.receiver.proof,
      }), true);
    } else {
      if (cause === 'credentials') {
        first.credentials = false;
        advanceTo(first.cutoff);
      } else first.providerError = new Error('Synthetic provider token failure');
      assert.equal(room.observe('guest', 'guest-seat').failure, 'unavailable');
    }
    await turn();
    const after = room.observe('guest', 'guest-seat');
    assert.equal(after.failure, 'unavailable');
    assert.equal(after.receiver, undefined);
    assert.deepEqual(after.seats, { host: 'confirmed', guest: 'confirmed' });
    assert.equal(publications.length, 1);
  });
}

test('RTC cutoff distinguishes stale seats, pending Release and healthy released media', async t => {
  const { rtc, publications, source, advanceTo } = await mediaFixture(t);
  function prepare() {
    const publication = rtc.prepare({
      roomId: 'synthetic-room', attempt: 1, revision: 'revision', source,
      isCurrent: () => true, onLoss() {},
    });
    t.after(() => publication.retire());
    return publication;
  }

  const expired = prepare();
  const [initial] = publications;
  await expired.prepared;
  advanceTo(initial.cutoff);
  assert.throws(() => expired.bind('guest', () => false), error =>
    error.message.includes('no longer current') && error.code === undefined);
  assert.throws(() => expired.bind('guest', () => true), { code: 'rtc-neutral-window-expired' });

  const pending = prepare();
  const [, second] = publications;
  await pending.prepared;
  second.receipt = Promise.withResolvers();
  const release = pending.release(() => true, () => true);
  advanceTo(second.cutoff);
  assert.throws(() => pending.bind('guest', () => true), error =>
    error.message.includes('window expired') && error.code === undefined);
  second.receipt.resolve();
  assert.equal(await release, false);

  const healthy = prepare();
  await healthy.prepared;
  assert.equal(await healthy.release(() => true, () => true), true);
  advanceTo(publications[2].cutoff);
  assert.equal(healthy.bind('guest', () => true).scope.generation, healthy.id);
});
