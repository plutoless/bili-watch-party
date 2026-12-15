import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Readable, Writable } from 'node:stream';
import { setImmediate, setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { createDetachedOpeningOwner } from '../src/detached-opening-owner.js';
import { createImporter, ImportError } from '../src/importer.js';
import { openingSourceIdentity } from '../src/opening-native.js';
import { startRtcProfile } from '../src/rtc-profile.js';
import { issueEnrollment } from './host-enrollment-fixture.js';
import { startServer } from '../src/server.js';

const source = 'https://www.bilibili.com/video/BV1TDyazeEuY';
async function setup(t, importVideo, { prepareData, ...options } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'watch-party-test-'));
  let app;
  t.after(async () => {
    await app?.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  async function start() {
    app = await startServer({ dataDir, port: 0, importVideo, ...options });
  }
  await prepareData?.(dataDir);
  await start();
  function request(path, { cookie, method = 'GET', body, headers } = {}) {
    return fetch(app.localOrigin + path, {
      method,
      headers: {
        ...(cookie && { Cookie: cookie }),
        ...(method === 'POST' && { Origin: app.origin, 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }
  async function login() {
    const response = await request('/api/session', {
      method: 'POST', body: { enrollment: issueEnrollment(dataDir, options.now?.()) },
    });
    assert.equal(response.status, 204);
    return response.headers.get('set-cookie').split(';')[0];
  }
  async function submit(cookie, url = source) {
    const response = await request('/api/rooms', { cookie, method: 'POST', body: { url } });
    return [response.status, await response.json()];
  }
  async function create(cookie, url = source, requestId = randomUUID()) {
    const response = await request('/api/paired-rooms', { cookie, method: 'POST', body: { url, requestId } });
    return [response.status, await response.json()];
  }
  async function status(cookie, id, expected) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await request('/api/rooms/' + id, { cookie });
      assert.equal(response.status, 200);
      const room = await response.json();
      if (room.status === expected) return room;
      await setTimeout(20);
    }
    assert.fail('Room did not reach ' + expected);
  }
  return {
    request, login, submit, create, status,
    dataDir,
    cleanSources: () => app.cleanSources(),
    async restart(whileStopped) {
      await app.close();
      app = null;
      whileStopped?.(dataDir);
      await start();
    },
  };
}

function openingMedia(retireExactly, controls) {
  const publications = [];
  return {
    publications,
    prepare(request, id = randomUUID()) {
      const prepared = Promise.withResolvers();
      const releaseEntered = Promise.withResolvers();
      const dispatchAllowed = Promise.withResolvers();
      const receipt = Promise.withResolvers();
      const credentials = new Map();
      const publication = {
        id, request, prepared, releaseEntered, dispatchAllowed, receipt, releases: 0, retirements: 0,
        bind(role, current) {
          assert.equal(request.isCurrent(), true);
          assert.equal(current(), true);
          const binding = { scope: { generation: id }, proof: randomUUID(), rtc: { token: randomUUID() } };
          credentials.set(role, binding);
          const deferred = publication.nextBinding;
          publication.nextBinding = undefined;
          return deferred ? deferred.promise.then(() => binding) : binding;
        },
        verify(role, binding, proof) {
          return request.isCurrent() && credentials.get(role) === binding && binding.proof === proof;
        },
        async release(current, dispatch) {
          releaseEntered.resolve();
          await dispatchAllowed.promise;
          if (!current() || !dispatch()) return false;
          publication.releases++;
          return receipt.promise;
        },
        async retire(stop) {
          publication.retirements++;
          dispatchAllowed.resolve();
          receipt.resolve(false);
          return typeof retireExactly === 'function' ? retireExactly(stop, publication) : retireExactly ?? true;
        },
        reconcileClose: async () => publication.reconcile ? publication.reconcile() : publication.exactEvidence === true,
        resourcesClosed: () => publication.closed ?? publication.retirements > 0,
      };
      if (controls) publication.controls = controls(publication);
      publications.push(publication);
      return { ...publication, prepared: prepared.promise };
    },
  };
}

async function setupOpening(t, {
  retireExactly, supportsDuration, controls, privateStore, media = openingMedia(retireExactly, controls),
} = {}) {
  let time = 1000;
  const deadlines = new Map();
  const scheduleRoomDeadline = (callback, delay) => {
    deadlines.set(callback, time + delay);
    return () => deadlines.delete(callback);
  };
  function advance(ms) {
    time += ms;
    for (const [callback, deadline] of deadlines) {
      if (deadline > time) continue;
      deadlines.delete(callback);
      callback();
    }
  }
  const importing = Promise.withResolvers();
  const finishImport = Promise.withResolvers();
  const rtcMedia = { ...media, supportsDuration };
  const app = await setup(t, async ({ output, update, signal }) => {
    update({ title: 'Synthetic opening' });
    importing.resolve();
    await Promise.race([finishImport.promise, setTimeout(30_000, undefined, { signal, ref: false })]);
    await writeFile(output, 'private synthetic source');
    return 30;
  }, { rtcMedia, privateStore, now: () => time, scheduleRoomDeadline });
  const host = await app.login();
  const guest = await approvePairing(app, host);
  const [, room] = await app.create(host);
  const url = '/api/rooms/' + room.id;
  await importing.promise;
  const current = {};
  const cookies = { host, guest };
  const open = async (role, cookie = cookies[role], page = { tabId: randomUUID(), pageId: randomUUID(), generation: 1 }) => {
    cookies[role] = cookie;
    const response = await post(app, url + '/open', cookie, page);
    assert.equal(response.status, 200);
    return current[role] = await response.json();
  };
  const observe = async role => {
    const response = await post(app, url + '/presence', cookies[role], { binding: current[role].binding });
    assert.equal(response.status, 200);
    return response.json();
  };
  const command = (role, action, fields = {}) => post(app, url + '/playback', cookies[role], {
    action, revision: current[role].playback.revision, binding: current[role].binding, ...fields,
  });
  const report = (receiver, action) => ({ action, publication: receiver.scope.generation, proof: receiver.proof });
  async function importSource() {
    finishImport.resolve();
    await app.status(host, room.id, 'ready');
  }
  async function prepare() {
    await observe('host');
    const pub = rtcMedia.publications.at(-1);
    assert.ok(pub);
    pub.prepared.resolve();
    const hostView = await observe('host');
    const guestView = await observe('guest');
    assert.equal(hostView.playback.phase, 'receiving');
    return [pub, hostView.playback.receiver, guestView.playback.receiver];
  }
  await open('host');
  await open('guest');
  return {
    app, host, guest, room, url, rtcMedia, open, observe, command, report, importSource, prepare,
    advance, current, now: () => time,
  };
}

test('first playback expires at the ready deadline on the original URL before a sweep', async t => {
  const r = await setupOpening(t);
  r.advance(3_600_000);
  await r.importSource();
  r.advance(86_400_000 - 1);
  await r.app.restart();
  assert.equal((await r.open('guest')).status, 'ready');
  r.advance(1);
  const expired = await r.app.request(r.url, { cookie: r.guest }).then(res => res.json());
  assert.equal(expired.status, 'expired');
  assert.equal(expired.playback.phase, 'expired');
  const refused = await r.command('guest', 'confirm');
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).status, 'expired');
  assert.equal(r.rtcMedia.publications.length, 0);
});

for (const remaining of [0, 1]) {
  test(`first playback dispatch with ${remaining} ms left in the ready window`, async t => {
    const r = await setupOpening(t);
    await r.importSource();
    r.advance(86_400_000 - 2);
    await r.open('host', await r.app.login());
    await r.open('guest');
    await r.command('host', 'confirm');
    await r.command('guest', 'confirm');
    const [pub, host, guest] = await r.prepare();
    await r.command('host', 'ready', r.report(host, 'ready'));
    await r.command('guest', 'ready', r.report(guest, 'ready'));
    await pub.releaseEntered.promise;
    r.advance(2 - remaining);
    pub.dispatchAllowed.resolve();
    await setImmediate();
    assert.equal(pub.releases, remaining);
    r.advance(remaining);
    pub.receipt.resolve(true);
    const result = await r.observe('guest');
    assert.equal(result.playback.phase, remaining ? 'playing' : 'expired');
    await r.app.restart();
    assert.equal((await r.open('guest')).status, remaining ? 'ready' : 'expired');
  });
}

for (const first of ['host', 'guest']) {
  test('RTC opening records ' + first + ' intent during import and waits for both current receivers', async t => {
    const r = await setupOpening(t);
    const other = first === 'host' ? 'guest' : 'host';
    assert.equal((await r.command(first, 'confirm')).status, 200);
    assert.deepEqual((await r.observe(other)).playback.seats, { [first]: 'confirmed', [other]: 'idle' });
    assert.equal((await r.command(other, 'confirm')).status, 200);
    assert.equal(r.rtcMedia.publications.length, 0);

    await r.importSource();
    const [pub, hostReceiver, guestReceiver] = await r.prepare();
    assert.notEqual(hostReceiver.rtc.token, guestReceiver.rtc.token);
    const path = '/media/' + r.room.id + '.mp4';
    assert.equal((await r.app.request(path, { cookie: r.host })).status, 404);
    assert.equal((await r.app.request(path, { cookie: r.guest })).status, 404);
    assert.equal((await post(r.app, r.url + '/presence', null, { binding: r.current.guest.binding })).status, 401);
    const read = await r.app.request(r.url, { cookie: r.guest }).then(res => res.json());
    assert.equal(read.mediaUrl, null);
    assert.equal(read.playback.receiver, undefined);

    assert.equal((await r.command('guest', 'cancel')).status, 403);
    assert.equal((await r.command('guest', 'ready', r.report(hostReceiver, 'ready'))).status, 409);
    // A blocked browser withholds its Ready until the local gesture succeeds.
    const held = await r.command('host', 'ready', r.report(hostReceiver, 'ready')).then(res => res.json());
    assert.equal(held.playback.phase, 'receiving');
    assert.equal(held.playback.seats.host, 'ready');
    assert.equal(held.playback.seats.guest, 'confirmed');
    assert.equal(pub.releases, 0);

    assert.equal((await r.command('guest', 'ready', r.report(guestReceiver, 'ready'))).status, 200);
    await pub.releaseEntered.promise;
    pub.dispatchAllowed.resolve();
    await setImmediate();
    assert.equal(pub.releases, 1);
    assert.equal((await r.command('host', 'cancel')).status, 409);
    assert.equal((await r.observe('host')).playback.phase, 'releasing');
    pub.receipt.resolve(true);
    assert.equal((await r.observe('host')).playback.phase, 'playing');
    assert.equal((await r.observe('guest')).playback.receiving, true);
    assert.equal((await r.command('guest', 'ready', r.report(guestReceiver, 'ready'))).status, 409);
    assert.equal(pub.releases, 1);
    assert.equal((await post(r.app, pairingPath, r.host, { action: 'revoke' })).status, 200);
    assert.equal((await post(r.app, r.url + '/presence', r.guest, { binding: r.current.guest.binding })).status, 401);
    assert.equal(pub.retirements, 1);
  });
}

test('RTC host cancellation fences a queued Release and rejects late Ready for that publication', async t => {
  const r = await setupOpening(t);
  await r.command('guest', 'confirm');
  await r.command('host', 'confirm');
  await r.importSource();
  const [pub, hostReceiver, guestReceiver] = await r.prepare();
  await r.command('host', 'ready', r.report(hostReceiver, 'ready'));
  await r.command('guest', 'ready', r.report(guestReceiver, 'ready'));
  await pub.releaseEntered.promise;
  const cancelled = await r.command('host', 'cancel').then(res => res.json());
  assert.equal(cancelled.playback.failure, 'cancelled');
  assert.equal((await r.command('guest', 'ready', r.report(guestReceiver, 'ready'))).status, 409);
  assert.equal(pub.releases, 0);
  assert.equal(pub.retirements, 1);
  assert.equal((await r.observe('guest')).playback.receiver, undefined);
  for (const role of ['host', 'guest']) {
    r.current[role].playback = (await r.observe(role)).playback;
    assert.equal((await r.command(role, 'confirm')).status, 200);
  }
  const [successor, newHost, newGuest] = await r.prepare();
  assert.notEqual(successor.id, pub.id);
  assert.equal((await r.command('guest', 'ready', r.report(guestReceiver, 'ready'))).status, 409);
  await r.command('host', 'ready', r.report(newHost, 'ready'));
  assert.equal((await r.observe('guest')).playback.phase, 'receiving');
  await r.command('guest', 'ready', r.report(newGuest, 'ready'));
  await successor.releaseEntered.promise;
  successor.dispatchAllowed.resolve();
  successor.receipt.resolve(true);
  assert.equal((await r.observe('guest')).playback.phase, 'playing');
  assert.equal(successor.releases, 1);
});

test('RTC spent retirement requires the exact reply even after process close', async () => {
  for (const matched of [true, false]) {
    const domain = 'linux-boottime:abcd:time:[1]';
    const stdout = new PassThrough();
    const retirement = Promise.withResolvers();
    let retireWrites = 0;
    const send = (request, fields) => stdout.write(JSON.stringify({
      id: request.id, generation: request.generation, incarnation: 'publisher', domain, ...fields,
    }) + '\n');
    const child = Object.assign(new EventEmitter(), {
      stdout,
      stdin: new Writable({
        write(bytes, _encoding, done) {
          const request = JSON.parse(bytes);
          if (request.op === 'hello') send(request, { event: 'hello', permitId: '' });
          if (request.op === 'issue') send(request, { event: 'permit', permitId: 'permit', expiryNs: request.expiryNs });
          if (request.op === 'release') send(request, {
            event: 'sent', outcome: 'sent', permitId: 'permit', sent: true, spent: true,
          });
          if (request.op === 'retire') {
            retireWrites++;
            retirement.resolve(request);
          }
          done();
        },
      }),
    });
    const supervisor = createDetachedOpeningOwner({ sample: () => ({ domain, ns: 1n }), spawnChild: () => child });
    const generation = 1;
    const owner = supervisor.openGeneration({ generation });
    await owner.request({ op: 'release', generation, expiresAt: 1000, canRelease: () => true });
    assert.equal(owner.spent(), true);
    const request = owner.request({ op: 'retire', generation });
    const written = await retirement.promise;
    child.stdin.emit('error', new Error('synthetic control interruption'));
    assert.equal((await request).event, 'unknown');
    send(written, {
      id: matched ? written.id : written.id + 1, event: 'retired', outcome: 'sent',
      permitId: 'permit', spent: true, teardowns: 1,
    });
    stdout.end();
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    assert.equal(await owner.reconcileRetirement(), matched);
    assert.equal(await owner.reconcileRetirement(), matched);
    assert.equal(retireWrites, 1);
    await supervisor.close();
  }
});

test('RTC reentry replaces either receiver on the same publication and fences obsolete authority', async t => {
  const r = await setupOpening(t);
  await r.command('host', 'confirm');
  await r.command('guest', 'confirm');
  await r.importSource();
  const [pub, hostReceiver, guestReceiver] = await r.prepare();
  await r.command('host', 'ready', r.report(hostReceiver, 'ready'));
  await r.command('guest', 'ready', r.report(guestReceiver, 'ready'));
  await pub.releaseEntered.promise;
  pub.dispatchAllowed.resolve();
  pub.receipt.resolve(true);
  assert.equal((await r.observe('guest')).playback.phase, 'playing');
  const pending = pub.nextBinding = Promise.withResolvers();
  const guestPage = { tabId: randomUUID(), pageId: randomUUID(), generation: 1 };
  const intervening = await r.open('guest', r.guest, guestPage);
  assert.equal(intervening.playback.receiver, undefined);
  const refreshedGuest = { ...guestPage, pageId: randomUUID(), generation: 2 };
  const current = await r.open('guest', r.guest, refreshedGuest);
  assert.equal(current.playback.publication, pub.id);
  assert.notEqual(current.playback.receiver.rtc.token, guestReceiver.rtc.token);
  pending.resolve();
  const stale = await post(r.app, r.url + '/presence', r.guest, { binding: intervening.binding });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).playback.receiver, undefined);
  const obsoleteOpen = await post(r.app, r.url + '/open', r.guest, guestPage);
  assert.equal(obsoleteOpen.status, 409);
  assert.equal((await obsoleteOpen.json()).playback.receiver, undefined);
  const repeated = await r.open('guest', r.guest, refreshedGuest);
  assert.equal(repeated.binding, current.binding);
  assert.deepEqual(repeated.playback.receiver, current.playback.receiver);
  const oldProof = await r.command('guest', 'lost', r.report(guestReceiver, 'lost'));
  assert.equal(oldProof.status, 409);
  assert.equal((await oldProof.json()).playback.receiver, undefined);
  const stillHost = (await r.observe('host')).playback;
  assert.equal(stillHost.receiving, true);
  assert.deepEqual(stillHost.receiver, hostReceiver);

  const hostReentry = await r.open('host');
  assert.equal(hostReentry.playback.publication, pub.id);
  assert.notEqual(hostReentry.playback.receiver.rtc.token, hostReceiver.rtc.token);
  const stillGuest = (await r.observe('guest')).playback;
  assert.equal(stillGuest.receiving, true);
  assert.deepEqual(stillGuest.receiver, current.playback.receiver);
  assert.equal((await post(r.app, r.url + '/open', null, refreshedGuest)).status, 401);
  assert.equal(r.rtcMedia.publications.length, 1);
  assert.equal(pub.releases, 1);
  assert.equal(pub.retirements, 0);

  assert.equal((await post(r.app, pairingPath, r.host, { action: 'revoke' })).status, 200);
  assert.equal((await post(r.app, r.url + '/open', r.guest, refreshedGuest)).status, 401);
  assert.equal((await r.open('host')).playback.receiver, undefined);
  assert.equal(pub.retirements, 1);
  assert.equal(r.rtcMedia.publications.length, 1);
});

async function releaseControlledRoom(t, { enabled = true, retireExactly, privateStore } = {}) {
  const operations = [];
  const completions = new Map();
  const r = await setupOpening(t, { retireExactly, privateStore, controls: enabled ? publication => {
    const completion = Promise.withResolvers();
    completions.set(publication.id, completion);
    return {
      completion: completion.promise,
      execute(operation, current) {
        assert.equal(current(), true);
        const reply = Promise.withResolvers();
        operations.push({ operation, current, reply });
        return reply.promise;
      },
    };
  } : undefined });
  await r.command('host', 'confirm');
  await r.command('guest', 'confirm');
  await r.importSource();
  const [pub, host, guest] = await r.prepare();
  await r.command('host', 'ready', r.report(host, 'ready'));
  await r.command('guest', 'ready', r.report(guest, 'ready'));
  await pub.releaseEntered.promise;
  pub.dispatchAllowed.resolve();
  pub.receipt.resolve(true);
  const playing = (await r.observe('host')).playback;
  assert.equal(playing.phase, 'playing');
  const fields = state => ({
    commandId: randomUUID(), publication: state.publication, controlRevision: state.control?.revision,
  });
  return { ...r, pub, playing, fields, operations, completions, completion: completions.get(pub.id) };
}

for (const phase of ['playing', 'paused']) {
  test(`expiry of a waiting sibling preserves the same ${phase} RTC Publication and local file`, async t => {
    const r = await setupOpening(t, { controls: () => ({
      completion: new Promise(() => {}),
      execute: async operation => ({ operation, outcome: 'applied', position: 7, playing: false }),
    }) });
    await r.importSource();
    const [, sibling] = await r.app.create(r.host);
    await r.app.status(r.host, sibling.id, 'ready');
    assert.equal((await readdir(join(r.app.dataDir, 'paired', 'media'))).length, 1);
    r.advance(86_400_000 - 1);
    await r.open('host', await r.app.login());
    await r.open('guest');
    await r.command('host', 'confirm');
    await r.command('guest', 'confirm');
    const [pub, host, guest] = await r.prepare();
    await r.command('host', 'ready', r.report(host, 'ready'));
    await r.command('guest', 'ready', r.report(guest, 'ready'));
    await pub.releaseEntered.promise;
    pub.dispatchAllowed.resolve();
    pub.receipt.resolve(true);
    const playing = (await r.observe('host')).playback;
    if (phase === 'paused') {
      assert.equal((await r.command('host', 'pause', {
        commandId: randomUUID(), publication: pub.id, controlRevision: playing.control.revision,
      })).status, 200);
    }
    assert.equal((await r.observe('host')).playback.phase, phase);
    r.advance(1);
    await r.app.cleanSources();
    assert.equal((await r.app.request('/api/rooms/' + sibling.id, { cookie: r.guest }).then(res => res.json())).status, 'expired');
    const after = (await r.observe('guest')).playback;
    assert.equal(after.phase, phase);
    assert.equal(after.publication, pub.id);
    assert.equal(pub.retirements, 0);
    assert.equal(await readFile(pub.request.source.path, 'utf8'), 'private synthetic source');
  });
}

test('upgrade expires a provably waiting legacy Room and preserves both ambiguous seat histories', async t => {
  const r = await releaseControlledRoom(t, {
    retireExactly: (park, pub) => park ? { publication: pub.id, position: 9, stoppedAt: r.now() } : true,
  });
  await r.command('host', 'pause', r.fields(r.playing));
  const pause = r.operations[0];
  pause.reply.resolve({ operation: pause.operation, outcome: 'applied', position: 9, playing: false });
  assert.equal((await r.observe('host')).playback.phase, 'paused');

  const [, waiting] = await r.app.create(r.host);
  const [, bothEntered] = await r.app.create(r.host);
  for (const room of [waiting, bothEntered]) await r.app.status(r.host, room.id, 'ready');
  for (const cookie of [r.host, r.guest]) {
    assert.equal((await post(r.app, '/api/rooms/' + bothEntered.id + '/open', cookie, {
      tabId: randomUUID(), pageId: randomUUID(), generation: 1,
    })).status, 200);
  }
  await r.app.restart(dataDir => {
    // Remove the new column to reproduce the previous schema after a graceful close.
    const db = new DatabaseSync(join(dataDir, 'rooms.sqlite'));
    try {
      db.exec('ALTER TABLE paired_rooms DROP COLUMN firstPlaybackUntil');
      for (const id of [r.room.id, bothEntered.id]) {
        assert.equal(db.prepare('SELECT count(DISTINCT role) n FROM room_pages WHERE roomId = ?').get(id).n, 2);
        for (const table of ['parked_rooms', 'source_readers', 'paired_room_terminals']) {
          assert.equal(db.prepare('SELECT count(*) n FROM ' + table + ' WHERE roomId = ?').get(id).n, 0);
        }
      }
    } finally { db.close(); }
  });
  const roomAt = id => r.app.request('/api/rooms/' + id, { cookie: r.guest }).then(res => res.json());
  assert.equal((await roomAt(waiting.id)).status, 'expired');
  assert.equal((await roomAt(bothEntered.id)).status, 'ready');
  const renewedHost = await r.app.login();
  assert.equal((await r.open('host', renewedHost)).status, 'ready');
  await r.open('guest');
  await r.command('host', 'confirm');
  await r.command('guest', 'confirm');
  for (let i = 0; i < 100 && r.rtcMedia.publications.length < 2; i++) await setTimeout(5);
  assert.equal(r.rtcMedia.publications.length, 2);
  const [pub, host, guest] = await r.prepare();
  assert.equal(pub.request.source.path, r.pub.request.source.path);
  await r.command('host', 'ready', r.report(host, 'ready'));
  await r.command('guest', 'ready', r.report(guest, 'ready'));
  await pub.releaseEntered.promise;
  pub.dispatchAllowed.resolve();
  pub.receipt.resolve(true);
  assert.equal((await r.observe('host')).playback.phase, 'playing');
  r.advance(68_000);
  await setImmediate();
  const parked = await r.open('host');
  assert.equal(parked.playback.savedPosition, 9);
  assert.equal((await r.command('host', 'resume')).status, 200);
  const [, fresh] = await r.app.create(renewedHost);
  await r.app.status(renewedHost, fresh.id, 'ready');
  await r.app.restart();
  assert.equal((await roomAt(fresh.id)).status, 'ready');
  assert.equal((await roomAt(waiting.id)).status, 'expired');
});

test('an empty RTC Room retires after uninterrupted absence and resumes at its saved position', async t => {
  const stop = Promise.withResolvers();
  const r = await releaseControlledRoom(t, {
    retireExactly: (savePosition, publication) => savePosition ? stop.promise.then(() => ({
      publication: publication.id, position: 16.25, stoppedAt: r.now(),
    })) : true,
  });
  const staleHost = r.current.host.binding;
  await r.open('host');
  r.advance(8_000 + 59_000);
  assert.equal((await r.command('host', 'confirm', { binding: staleHost })).status, 409);
  assert.equal((await r.command('host', 'ready', { revision: randomUUID(), publication: r.pub.id, proof: randomUUID() })).status, 409);
  assert.equal((await r.observe('guest')).playback.publication, r.pub.id);
  r.advance(8_000 + 59_999);
  await setImmediate();
  assert.equal(r.pub.retirements, 0);
  r.advance(1);
  await setImmediate();
  assert.equal(r.pub.retirements, 1);

  assert.equal((await r.open('guest')).playback.phase, 'parking');
  stop.resolve();
  const guest = await r.observe('guest');
  assert.equal(guest.playback.phase, 'parked');
  assert.equal(guest.playback.savedPosition, 16.25);
  assert.equal(guest.playback.resumeUntil, r.now() + 86_400_000);
  assert.equal(guest.playback.canResume, false);
  const host = await r.open('host');
  assert.equal(host.id, r.room.id);
  assert.equal(host.playback.savedPosition, 16.25);
  assert.equal(host.playback.canResume, true);
  const [, other] = await r.app.create(r.host, source + '?p=01');
  assert.notEqual(other.id, r.room.id);
  await r.app.status(r.host, other.id, 'ready');
  const url = '/api/rooms/' + other.id;
  for (const cookie of [r.host, r.guest]) {
    const { binding, playback } = await (await post(r.app, url + '/open', cookie, {
      tabId: randomUUID(), pageId: randomUUID(), generation: 1,
    })).json();
    assert.equal((await post(r.app, url + '/playback', cookie, {
      action: 'confirm', binding, revision: playback.revision,
    })).status, 200);
  }
  const repeat = r.rtcMedia.publications.at(-1);
  assert.equal(repeat.request.roomId, other.id);
  assert.equal(repeat.request.source.path, r.pub.request.source.path);
  assert.equal(repeat.request.startPosition, 0);
  assert.notEqual(repeat.id, r.pub.id);
  assert.equal((await r.command('guest', 'resume', { revision: guest.playback.revision })).status, 403);
  assert.equal((await r.command('host', 'resume')).status, 200);
  const resuming = (await r.observe('guest')).playback;
  assert.equal(resuming.phase, 'waiting');
  assert.equal(resuming.resumeUntil, guest.playback.resumeUntil);
  assert.equal((await r.command('host', 'resume')).status, 409);
  await r.command('guest', 'confirm', { revision: (await r.observe('guest')).playback.revision });
  const [successor, hostReceiver, guestReceiver] = await r.prepare();
  assert.notEqual(successor.id, r.pub.id);
  assert.equal(successor.request.startPosition, 16.25);
  const revision = (await r.observe('guest')).playback.revision;
  await r.command('host', 'ready', { revision, ...r.report(hostReceiver, 'ready') });
  await r.command('guest', 'ready', { revision, ...r.report(guestReceiver, 'ready') });
  await successor.releaseEntered.promise;
  successor.dispatchAllowed.resolve();
  successor.receipt.resolve(true);
  assert.equal((await r.observe('host')).playback.control.position, 16.25);
  assert.equal(r.pub.retirements, 1);
});

for (const unconfirmedSeek of [false, true]) {
  test('resumed RTC Publication owns its controls and Finish after a prior Seek, unconfirmed=' + unconfirmedSeek, async t => {
    const r = await releaseControlledRoom(t, {
      retireExactly: (savePosition, publication) => savePosition ? { publication: publication.id, position: 16.25, stoppedAt: r.now() } : true,
    });
    assert.equal((await r.command('host', 'seek', { ...r.fields(r.playing), position: 10 })).status, 200);
    const seek = r.operations[0];
    seek.reply.resolve({ operation: seek.operation, outcome: 'applied', position: 10, playing: true });
    const sought = (await r.observe('host')).playback;
    assert.equal(sought.control.position, 10);
    if (unconfirmedSeek) {
      assert.equal((await r.command('host', 'seek', { ...r.fields(sought), position: 12 })).status, 200);
      const uncertain = r.operations[1];
      uncertain.reply.resolve({ operation: uncertain.operation, outcome: 'unconfirmed' });
      assert.equal((await r.observe('host')).playback.control.failure, 'unconfirmed');
    }

    r.advance(68_000);
    await setImmediate();
    const parked = await r.open('host');
    assert.equal(parked.id, r.room.id);
    assert.equal(parked.playback.savedPosition, 16.25);
    assert.equal((await r.command('host', 'resume')).status, 200);
    await r.open('guest');
    assert.equal((await r.command('guest', 'confirm')).status, 200);
    const [successor, hostReceiver, guestReceiver] = await r.prepare();
    assert.notEqual(successor.id, r.pub.id);
    const revision = (await r.observe('host')).playback.revision;
    await r.command('host', 'ready', { revision, ...r.report(hostReceiver, 'ready') });
    await r.command('guest', 'ready', { revision, ...r.report(guestReceiver, 'ready') });
    await successor.releaseEntered.promise;
    successor.dispatchAllowed.resolve();
    successor.receipt.resolve(true);

    const playing = (await r.observe('host')).playback;
    assert.equal(playing.control.position, 16.25);
    assert.equal((await r.command('host', 'pause', r.fields(playing))).status, 200);
    const pause = r.operations.at(-1);
    assert.equal(pause.operation.publication, successor.id);
    pause.reply.resolve({ operation: pause.operation, outcome: 'applied', position: 20, playing: false });
    const paused = (await r.observe('host')).playback;
    assert.equal((await r.command('host', 'play', r.fields(paused))).status, 200);
    const play = r.operations.at(-1);
    play.reply.resolve({ operation: play.operation, outcome: 'applied', position: 20, playing: true });
    assert.equal((await r.observe('host')).playback.phase, 'playing');

    r.completion.resolve({ publication: r.pub.id, outcome: 'finished', position: 30, seek: seek.operation });
    assert.equal((await r.observe('guest')).playback.publication, successor.id);
    r.completions.get(successor.id).resolve({ publication: successor.id, outcome: 'finished', position: 30 });
    assert.equal((await r.observe('guest')).playbackTerminal, 'finished');
  });
}

test('stale RTC activity cannot renew the last lease or postpone empty retirement', async t => {
  const r = await releaseControlledRoom(t, { retireExactly: () => true });
  const oldGuest = r.current.guest.binding;
  const guest = await r.open('guest');
  r.advance(67_000);
  assert.equal((await r.command('guest', 'confirm', { binding: oldGuest })).status, 409);
  assert.equal((await r.command('guest', 'ready', {
    binding: guest.binding, publication: r.pub.id, proof: randomUUID(),
  })).status, 409);
  assert.equal((await post(r.app, r.url + '/presence', null, { binding: guest.binding })).status, 401);
  r.advance(1_000);
  await setImmediate();
  assert.equal(r.pub.retirements, 1);
  assert.equal((await r.open('host')).playback.phase, 'failed');
});

async function parkControlledRoom(t) {
  const r = await releaseControlledRoom(t, {
    retireExactly: (parking, publication) => parking ? { publication: publication.id, position: 7, stoppedAt: r.now() } : true,
  });
  r.advance(68_000);
  await setImmediate();
  return r;
}

test('an RTC Parked Room survives restart and expires at the original stop deadline', async t => {
  const r = await parkControlledRoom(t);
  const parked = await r.open('host');
  assert.equal(parked.playback.phase, 'parked');
  await r.app.restart();
  r.advance(24 * 60 * 60_000 - 1);
  const host = await r.open('host', await r.app.login());
  assert.equal(host.id, r.room.id);
  assert.equal(host.playback.savedPosition, 7);
  assert.equal(host.playback.canResume, true);
  assert.equal((await r.command('host', 'resume', { binding: parked.binding })).status, 409);
  assert.equal((await post(r.app, r.url + '/playback', null, {
    action: 'resume', binding: host.binding, revision: host.playback.revision,
  })).status, 401);
  r.advance(1);
  assert.equal((await r.command('host', 'resume')).status, 409);
  const guest = await r.open('guest');
  assert.equal(guest.playback.phase, 'expired');
  assert.equal((await (await r.app.request(guestEntry, { cookie: r.guest })).json()).roomId, null);
  assert.equal(guest.playback.savedPosition, undefined);
  assert.equal((await r.observe('host')).playback.phase, 'expired');
  assert.equal(r.rtcMedia.publications.length, 1);
});

async function prepareResumeBeforeCutoff(t) {
  const r = await parkControlledRoom(t);
  r.advance(24 * 60 * 60_000 - 1_000);
  const host = await r.open('host', await r.app.login());
  assert.equal(host.presence.guest, false);
  assert.equal(host.playback.canResume, true);
  assert.equal((await r.command('host', 'resume')).status, 200);
  await r.open('guest');
  assert.equal((await r.command('guest', 'confirm')).status, 200);
  const [publication, hostReceiver, guestReceiver] = await r.prepare();
  const revision = (await r.observe('host')).playback.revision;
  assert.equal((await r.command('host', 'ready', { revision, ...r.report(hostReceiver, 'ready') })).status, 200);
  const guestReady = () => r.command('guest', 'ready', { revision, ...r.report(guestReceiver, 'ready') });
  return { r, publication, guestReady };
}

test('a guest becoming ready after the Resume cutoff cannot release playback', async t => {
  const { r, publication, guestReady } = await prepareResumeBeforeCutoff(t);
  r.advance(1_001);
  const late = await guestReady();
  assert.equal(late.status, 409);
  assert.equal((await late.json()).playback.phase, 'expired');
  assert.equal(publication.releases, 0);
});

test('ready seats cannot dispatch a resumed RTC Publication at the exact cutoff', async t => {
  const { r, publication, guestReady } = await prepareResumeBeforeCutoff(t);
  assert.equal((await guestReady()).status, 200);
  await publication.releaseEntered.promise;
  r.advance(1_000);
  publication.dispatchAllowed.resolve();
  await setImmediate();
  assert.equal(publication.releases, 0);
  assert.equal((await r.observe('host')).playback.phase, 'expired');
});

test('a resumed RTC Publication dispatched before the cutoff accepts its late receipt', async t => {
  const { r, publication, guestReady } = await prepareResumeBeforeCutoff(t);
  assert.equal((await guestReady()).status, 200);
  await publication.releaseEntered.promise;
  r.advance(999);
  publication.dispatchAllowed.resolve();
  await setImmediate();
  assert.equal(publication.releases, 1);
  r.advance(2);
  assert.equal((await r.observe('host')).playback.phase, 'releasing');
  publication.receipt.resolve(true);
  const playing = (await r.observe('host')).playback;
  assert.equal(playing.publication, publication.id);
  assert.equal(playing.phase, 'playing');
  assert.equal(playing.control.position, 7);
});

test('RTC shutdown saves a late exact stop when the publication resources are already closed', async t => {
  const tried = Promise.withResolvers();
  const r = await releaseControlledRoom(t, { retireExactly: () => false });
  const stoppedAt = r.now() + 68_000;
  let retries = 0;
  let exact = false;
  r.pub.reconcile = () => {
    if (++retries === 3) {
      tried.resolve();
      return { publication: randomUUID(), position: 5, stoppedAt };
    }
    return exact ? { publication: r.pub.id, position: 9, stoppedAt } : false;
  };
  r.advance(68_000);
  await tried.promise;
  r.advance(1_000);
  exact = true;
  await r.app.restart();
  const parked = await r.open('guest');
  assert.equal(parked.playback.phase, 'parked');
  assert.equal(parked.playback.savedPosition, 9);
  assert.equal(r.pub.retirements, 1);
  assert.equal(retries, 4);
});

test('an unsupported successor leaves the saved position but withdraws RTC Resume', async t => {
  const r = await releaseControlledRoom(t, {
    retireExactly: (parking, publication) => parking ? { publication: publication.id, position: 9, stoppedAt: r.now() } : true,
  });
  r.advance(68_000);
  await setImmediate();
  await r.open('host');
  assert.equal((await r.command('host', 'resume')).status, 200);
  await r.open('guest');
  assert.equal((await r.command('guest', 'confirm')).status, 200);
  const successor = r.rtcMedia.publications.at(-1);
  successor.prepared.reject(Object.assign(new Error('Synthetic unsupported source'), { code: 'unsupported-source' }));
  const failed = (await r.observe('host')).playback;
  assert.equal(failed.unsupportedSource, true);
  assert.equal((await r.command('host', 'cancel', { revision: failed.revision })).status, 200);
  const parked = (await r.observe('host')).playback;
  assert.equal(parked.phase, 'parked');
  assert.equal(parked.savedPosition, 9);
  assert.equal(parked.canResume, false);
  assert.equal((await r.command('host', 'resume', { revision: parked.revision })).status, 409);
});

test('RTC controls acknowledge one current host command across refresh and rebind a paused guest', async t => {
  const r = await releaseControlledRoom(t);
  const fields = r.fields(r.playing);
  for (const action of ['pause', 'play', 'seek', 'end']) {
    const input = action === 'seek' ? { ...fields, position: 12 } : fields;
    assert.equal((await r.command('guest', action, input)).status, 403, action);
    const body = { ...input, action, binding: r.current.host.binding };
    assert.equal((await post(r.app, r.url + '/playback', null, body)).status, 401, action);
  }
  assert.equal(r.operations.length, 0);
  const accepted = await r.command('host', 'pause', fields);
  assert.equal(accepted.status, 200);
  const pending = (await accepted.json()).playback;
  assert.equal(pending.phase, 'playing');
  assert.equal(pending.control.pending, 'pause');
  assert.equal((await r.command('host', 'pause', fields)).status, 200);
  assert.equal((await r.command('host', 'seek', { ...r.fields(pending), position: 12 })).status, 409);
  assert.equal(r.operations.length, 1);
  const oldHost = r.current.host.binding;
  const refreshed = await r.open('host');
  assert.equal(refreshed.playback.control.pending, 'pause');
  assert.equal((await r.command('host', 'pause', { ...fields, binding: oldHost })).status, 409);
  const pause = r.operations[0];
  assert.equal(pause.current(), true);
  pause.reply.resolve({ operation: pause.operation, outcome: 'applied', position: 4, playing: false });
  const paused = (await r.observe('host')).playback;
  assert.equal(paused.phase, 'paused');
  assert.equal(paused.control.position, 4);
  const partner = (await r.observe('guest')).playback;
  assert.equal(partner.phase, 'paused');
  assert.equal(partner.publication, r.pub.id);
  for (let poll = 0; poll < 10; poll++) {
    r.advance(7_000);
    const host = await r.observe('host');
    assert.equal(host.playback.publication, r.pub.id);
    assert.equal(host.presence.host, true);
    assert.equal(host.playback.displayPosition, 4);
  }
  const seekResponse = await r.command('host', 'seek', { ...r.fields(paused), position: 12 });
  assert.equal(seekResponse.status, 200);
  const seek = r.operations[1];
  assert.equal(seek.operation.position, 12);
  assert.equal(seek.operation.playing, false);
  seek.reply.resolve({ operation: seek.operation, outcome: 'applied', position: 12, playing: false });
  const guest = await r.open('guest');
  assert.equal(guest.playback.phase, 'paused');
  assert.equal(guest.playback.control.position, 12);
  assert.ok(guest.playback.receiver);
  assert.equal(guest.playback.publication, r.pub.id);
  const lost = await r.command('guest', 'lost', r.report(guest.playback.receiver, 'lost'));
  assert.notEqual((await lost.json()).playback.receiver.proof, guest.playback.receiver.proof);
  assert.equal((await r.command('guest', 'lost', r.report(guest.playback.receiver, 'lost'))).status, 409);
  assert.equal((await r.command('host', 'play', r.fields(guest.playback))).status, 200);
  const play = r.operations[2];
  play.reply.resolve({ operation: play.operation, outcome: 'applied', position: 12, playing: true });
  const resumed = (await r.observe('guest')).playback;
  assert.equal(resumed.phase, 'playing');
  r.advance(2_000);
  assert.equal((await r.observe('guest')).playback.displayPosition, 14);
  assert.equal((await r.command('host', 'seek', { ...r.fields(resumed), position: 3 })).status, 200);
  const playingSeek = r.operations[3];
  assert.equal(playingSeek.operation.playing, true);
  playingSeek.reply.resolve({ operation: playingSeek.operation, outcome: 'applied', position: 3, playing: true });
  const sought = (await r.observe('guest')).playback;
  assert.equal(sought.phase, 'playing');
  assert.equal(sought.control.position, 3);
  assert.equal(r.pub.releases, 1);
  assert.equal(r.pub.retirements, 0);
});

test('RTC controls cannot renew an expired host seat before authorization', async t => {
  const r = await releaseControlledRoom(t);
  r.advance(8_000);
  await r.observe('guest');
  const pause = r.fields(r.playing);
  const expired = await r.command('host', 'pause', pause);
  assert.equal(expired.status, 409);
  const denied = await expired.json();
  assert.equal(denied.presence.host, false);
  assert.equal(denied.playback.receiver, undefined);
  assert.equal((await r.command('host', 'pause', pause)).status, 409);
  assert.equal(r.operations.length, 0);
  assert.equal((await r.observe('host')).presence.host, true);
  assert.equal((await r.command('host', 'pause', pause)).status, 200);
  assert.equal(r.operations.length, 1);
});

test('RTC End fences an outstanding command and keeps the newer Room and Pairing intact', async t => {
  const r = await releaseControlledRoom(t);
  assert.equal((await r.command('host', 'pause', r.fields(r.playing))).status, 200);
  const [, newer] = await r.app.create(r.host);
  const old = await r.observe('guest');
  assert.equal(old.playback.publication, r.pub.id);
  assert.equal(r.pub.retirements, 0);
  const end = r.fields(old.playback);
  assert.equal((await r.command('host', 'end', end)).status, 200);
  assert.equal((await r.command('host', 'pause', r.fields(r.playing))).status, 409);
  const pause = r.operations[0];
  assert.equal(pause.current(), false);
  pause.reply.resolve({ operation: pause.operation, outcome: 'applied', position: 4, playing: false });
  r.completion.resolve({ publication: r.pub.id, outcome: 'finished', position: 30 });
  assert.equal((await r.command('host', 'end', end)).status, 200);
  const ended = await r.open('guest');
  assert.equal(ended.playbackTerminal, 'ended');
  assert.equal(ended.playback.phase, 'ended');
  assert.equal(ended.playback.receiver, undefined);
  assert.equal(r.pub.retirements, 1);
  const entry = await r.app.request('/api/pairing/entry', { headers: { cookie: r.guest } });
  assert.equal((await entry.json()).roomId, newer.id);
  await r.app.restart();
  const afterRestart = await r.open('guest');
  assert.equal(afterRestart.playbackTerminal, 'ended');
  assert.equal(afterRestart.playback.receiver, undefined);
  assert.equal(r.rtcMedia.publications.length, 1);
});

for (const exact of [true, false]) {
  test('RTC End reconciles autonomously with exact retirement ' + exact, { timeout: 5000 }, async t => {
    const initial = Promise.withResolvers();
    const r = await releaseControlledRoom(t, { retireExactly: () => initial.promise });
    const pause = r.fields(r.playing);
    assert.equal((await r.command('host', 'pause', pause)).status, 200);
    const state = (await r.observe('host')).playback;
    const end = r.fields(state);
    const accepted = await r.command('host', 'end', end);
    assert.equal(accepted.status, 200);
    const closing = await accepted.json();
    assert.equal(closing.playbackTerminal, 'ending');
    assert.equal(closing.playback.receiver, undefined);
    assert.equal(closing.playback.retiring, true);
    assert.equal((await r.command('host', 'pause', pause)).status, 409);
    assert.equal((await r.command('host', 'end', end)).status, 200);
    assert.equal((await r.open('guest')).playback.receiver, undefined);
    assert.equal(r.pub.request.isCurrent(), false);

    r.operations[0].reply.resolve({ operation: r.operations[0].operation, outcome: 'applied', position: 4, playing: false });
    r.completion.resolve({ publication: r.pub.id, outcome: 'finished', position: 30 });
    const reconciled = Promise.withResolvers();
    let attempts = 0;
    r.pub.reconcile = () => {
      ++attempts;
      if (exact || attempts === 3) reconciled.resolve();
      return exact;
    };
    initial.resolve(false);
    // No HTTP request can drive this retry.
    await reconciled.promise;
    await setImmediate();
    const result = await r.observe('guest');
    assert.equal(result.playbackTerminal, exact ? 'ended' : 'end-unconfirmed');
    assert.equal((await (await r.app.request(guestEntry, { cookie: r.guest })).json()).roomId, null);
    assert.equal(result.playback.retiring, !exact);
    assert.equal(result.playback.failure, exact ? undefined : 'cleanup');
    assert.equal(result.playback.receiver, undefined);
    assert.equal(r.pub.retirements, 1);
    assert.equal(attempts, exact ? 1 : 3);
    await r.app.restart();
    assert.equal((await r.open('guest')).playbackTerminal, exact ? 'ended' : 'end-unconfirmed');
  });
}

test('RTC End shutdown rejects open resources until exact closure is confirmed', { timeout: 5000 }, async t => {
  const r = await releaseControlledRoom(t, { retireExactly: false });
  r.pub.closed = false;
  let reconciliations = 0;
  r.pub.reconcile = () => {
    reconciliations++;
    if (r.pub.exactEvidence) r.pub.closed = true;
    return r.pub.exactEvidence === true;
  };
  try {
    assert.equal((await r.command('host', 'end', r.fields(r.playing))).status, 200);
    await assert.rejects(r.app.restart(), { message: 'RTC reader or publisher cleanup remains unconfirmed' });
    assert.equal(r.pub.retirements, 1);
    assert.equal(reconciliations, 4, 'three autonomous attempts and one shutdown reconciliation');
    assert.equal(r.pub.closed, false);
  } finally {
    r.pub.exactEvidence = true;
  }
  await r.app.restart();
  assert.equal(reconciliations, 5);
  assert.equal(r.pub.closed, true);
  const ended = await r.open('guest');
  assert.equal(ended.playbackTerminal, 'ended');
  assert.equal(ended.playback.receiver, undefined);
});

for (const outcome of ['finished', 'failed']) {
  test('RTC completion projects ' + outcome + ' and never reissues media', async t => {
    const r = await releaseControlledRoom(t);
    if (outcome === 'finished') {
      assert.equal((await r.command('host', 'seek', { ...r.fields(r.playing), position: 20 })).status, 200);
      const seek = r.operations[0];
      seek.reply.resolve({ operation: seek.operation, outcome: 'applied', position: 20, playing: true });
      await r.observe('guest');
      r.completion.resolve({ publication: r.pub.id, outcome, position: 30, seek: seek.operation });
    } else {
      assert.equal((await r.command('host', 'seek', { ...r.fields(r.playing), position: 20 })).status, 200);
      const seek = r.operations[0];
      seek.reply.resolve({ operation: seek.operation, outcome: 'failed' });
    }
    const state = await r.open('guest');
    assert.equal(state.playbackTerminal, outcome);
    assert.equal(state.playback.phase, outcome);
    assert.equal(state.playback.receiver, undefined);
    assert.equal(r.pub.retirements, 1);
  });
}

test('Finish keeps its source until the same RTC Publication confirms closure', async t => {
  const close = Promise.withResolvers();
  let bytes;
  const privateStore = {
    identity: 'test/private',
    async put(key, path) { bytes = await readFile(path); },
    async get() { return Readable.from([bytes]); },
  };
  const r = await releaseControlledRoom(t, { privateStore, retireExactly: () => close.promise });
  const path = r.pub.request.source.path;
  r.completion.resolve({ publication: r.pub.id, outcome: 'finished', position: 30 });
  assert.equal((await r.open('guest')).playbackTerminal, 'finished');
  await r.app.cleanSources();
  assert.deepEqual(await readFile(path), bytes);
  close.resolve(true);
  await setImmediate();
  await r.app.cleanSources();
  await assert.rejects(readFile(path), { code: 'ENOENT' });
});

test('RTC timeout keeps the last acknowledged state and allows End without redispatch', async t => {
  const r = await releaseControlledRoom(t);
  const fields = r.fields(r.playing);
  assert.equal((await r.command('host', 'pause', fields)).status, 200);
  const pause = r.operations[0];
  pause.reply.resolve({ operation: pause.operation, outcome: 'unconfirmed' });
  const current = (await r.observe('guest')).playback;
  assert.equal(current.phase, 'playing');
  assert.equal(current.control.position, 0);
  assert.equal(current.control.failure, 'unconfirmed');
  assert.equal((await r.command('host', 'pause', fields)).status, 200);
  assert.equal((await r.command('host', 'pause', r.fields(current))).status, 409);
  assert.equal(r.operations.length, 1);
  assert.equal(r.pub.retirements, 0);
  assert.equal((await r.command('host', 'end', r.fields(current))).status, 200);
});

test('RTC completion from a superseded source timeline cannot mark the Room finished', async t => {
  const r = await releaseControlledRoom(t);
  assert.equal((await r.command('host', 'seek', { ...r.fields(r.playing), position: 20 })).status, 200);
  const seek = r.operations[0];
  seek.reply.resolve({ operation: seek.operation, outcome: 'applied', position: 20, playing: true });
  assert.equal((await r.observe('guest')).playback.control.position, 20);
  r.completion.resolve({ publication: r.pub.id, outcome: 'finished', position: 30 });
  const state = await r.open('guest');
  assert.equal(state.playbackTerminal, 'failed');
  assert.equal(state.playback.receiver, undefined);
});

test('opening-only RTC Publications withhold shared controls', async t => {
  const r = await releaseControlledRoom(t, { enabled: false });
  assert.equal(r.playing.control, undefined);
  assert.equal((await r.command('host', 'pause', {
    commandId: randomUUID(), publication: r.pub.id, controlRevision: randomUUID(),
  })).status, 409);
  assert.equal(r.pub.retirements, 0);
});

test('RTC neutral window expires without discarding either current seat’s intent', async t => {
  const r = await setupOpening(t);
  await r.command('host', 'confirm');
  await r.command('guest', 'confirm');
  await r.importSource();
  const [expired, oldHost, oldGuest] = await r.prepare();
  await r.command('host', 'ready', r.report(oldHost, 'ready'));
  assert.equal((await r.command('guest', 'permission-pending', r.report(oldGuest, 'permission-pending'))).status, 200);
  expired.request.onLoss('window');
  await setImmediate();
  const [, hostReceiver, guestReceiver] = await r.prepare();
  assert.equal(expired.retirements, 1);
  assert.deepEqual((await r.observe('host')).playback.seats, { host: 'confirmed', guest: 'confirmed' });
  assert.equal((await r.command('guest', 'ready', r.report(oldGuest, 'ready'))).status, 409);
  assert.equal((await r.command('host', 'ready', r.report(hostReceiver, 'ready'))).status, 200);
  assert.equal((await r.observe('host')).playback.phase, 'receiving');
  assert.equal((await r.command('guest', 'ready', r.report(guestReceiver, 'ready'))).status, 200);
});

test('RTC duration incompatibility is visible as soon as the private import is ready', async t => {
  const r = await setupOpening(t, { supportsDuration: duration => duration < 30 });
  await r.importSource();
  const view = await r.observe('host');
  assert.equal(view.status, 'ready');
  assert.equal(view.duration, 30);
  assert.equal(view.playback.unsupportedSource, true);
  assert.equal((await r.command('host', 'confirm')).status, 409);
  assert.equal(r.rtcMedia.publications.length, 0);
});

for (const permanent of [true, false]) {
  test('RTC source rejection preserves import and distinguishes permanent=' + permanent, async t => {
    const r = await setupOpening(t);
    await r.command('host', 'confirm');
    await r.command('guest', 'confirm');
    await r.importSource();
    await r.observe('host');
    const [pub] = r.rtcMedia.publications;
    pub.prepared.reject(Object.assign(new Error('Synthetic preparation failure'),
      permanent ? { code: 'unsupported-source' } : {}));
    await setImmediate();
    const view = await r.observe('host');
    assert.equal(view.status, 'ready');
    assert.equal(view.mediaUrl, null);
    assert.equal(view.playback.unsupportedSource, permanent);
    assert.equal((await r.command('host', 'confirm')).status, permanent ? 409 : 200);
  });
}

test('RTC decoded AAC overlap reaches both Room seats through profile custody', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rtc-opening-audio-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const profileModule = join(directory, 'profile.mjs');
  const rawProfile = join(directory, 'raw-profile.json');
  await writeFile(rawProfile, JSON.stringify({
    version: 1, name: 'decoded-source-arm64', sourceFrameRate: '30000/1001', sampleAspects: ['1:1', '640:639'],
  }));
  await writeFile(profileModule, `
    import assert from 'node:assert/strict';
    import { readSync } from 'node:fs';
    export function prepareProfile({ input, records, profile }) {
      const source = Buffer.alloc(24);
      assert.equal(readSync(input.sourceFd, source, 0, source.length, 0), source.length);
      assert.equal(source.toString(), 'private synthetic source');
      assert.deepEqual(records.map(({ kind, pts }) => [kind, pts]), [['V', 0], ['A', 0]]);
      assert.equal(profile.sourceFrameRate, '30000/1001');
      assert.equal(profile.width, 852);
      return 'a'.repeat(64);
    }
  `);
  const profile = {
    name: 'decoded-source-arm64', publisherInput: 'decoded-fd', width: 852, height: 480, sourceFrameRate: '30000/1001',
  };
  const records = [
    { kind: 'V', key: true, pts: 0, payload: Buffer.from('synthetic video') },
    { kind: 'A', pts: 0, aux: 0, payload: Buffer.alloc(960) },
  ];
  for (const mode of ['overlap', 'overlap with buffered tail', 'continuous', 'timeout', 'short read', 'ambiguous',
    'fractional PTS', 'fractional count', 'late inconsistency', 'corrupt frame warning']) {
    await t.test(mode, async t => {
      const unsupported = mode === 'overlap' || mode === 'overlap with buffered tail';
      const decoder = join(directory, 'decode-' + mode);
      await writeFile(decoder, `#!${process.execPath}
        if (process.argv[2] === '--fixture-warmup') process.exit(0);
        const assert = require('node:assert/strict');
        const { readFileSync } = require('node:fs');
        assert.equal(readFileSync(3, 'utf8'), 'private synthetic source');
        const args = process.argv.slice(2);
        assert.equal(args[args.indexOf('-i') + 1], '/proc/self/fd/3');
        const filter = args[args.indexOf('-af') + 1];
        assert.match(filter, /^aresample=48000:osf=s16:ochl=mono,asetnsamples=n=480:p=0,asettb=1\\/48000,.*ashowinfo$/);
        const muxLimit = Number(args[args.indexOf('-frames:a') + 1]);
        assert.equal(muxLimit, 8);
        const mode = ${JSON.stringify(mode)};
        if (mode === 'timeout') {
          setTimeout(() => {}, 10000);
        } else {
          const trim = /,atrim=end_sample=(\\d+),ashowinfo$/.exec(filter);
          const incoming = mode === 'overlap with buffered tail' ? 9 : 8;
          const accounted = trim ? Math.min(incoming, Number(trim[1]) / 480) : incoming;
          for (let index = 0; index < accounted; index++) {
            const regular = index * 480;
            const pts = mode === 'late inconsistency' && index === 5 ? 2310
              : mode !== 'continuous' && index === 7 ? (mode === 'fractional PTS' ? '2801.5' : 2801) : regular;
            const count = mode === 'fractional count' && index === 7 ? '480.5' : 480;
            const fields = mode === 'ambiguous' && index === 7 ? 'missing data'
              : 'n:' + index + ' pts:' + pts + ' pts_time:0 pos:99 fmt:s16 channels:1 chlayout:mono rate:48000 nb_samples:' + count;
            process.stderr.write('[Parsed_ashowinfo_' + (trim ? 4 : 3) + ' @ 0x1] [info] ' + fields + '\\n');
          }
          if (mode === 'overlap' || mode === 'overlap with buffered tail') {
            process.stderr.write('[s16le @ 0x1] [error] Application provided invalid, non monotonically increasing dts to muxer in stream 0: 2880 >= 2801\\n');
          }
          if (mode === 'corrupt frame warning') {
            process.stderr.write('[aac @ 0x1] [warning] corrupt decoded frame\\n');
          }
          const bytes = Math.min(accounted, muxLimit) * 960;
          process.stdout.write(Buffer.alloc(mode === 'short read' ? bytes - 1 : bytes));
        }
      `, { mode: 0o700 });
      // First execution of a generated script on macOS can spend the audio
      // deadline before Node enters the fixture. Prime the exact executable
      // outside preparation without running its simulated decoder.
      const warmup = spawnSync(decoder, ['--fixture-warmup'], {
        stdio: 'ignore', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
        timeout: 5_000, killSignal: 'SIGKILL',
      });
      assert.ifError(warmup.error);
      assert.equal(warmup.status, 0);
      const native = openingMedia();
      let job, preparations = 0;
      let closureVisible = false;
      t.after(() => { closureVisible = true; });
      const r = await setupOpening(t, { media: {
        prepare(request) {
          preparations++;
          const controller = new AbortController();
          const { path: mediaPath, duration } = request.source;
          const currentJob = job = startRtcProfile({
            input: { mediaPath, sourceIdentity: openingSourceIdentity(mediaPath), signal: controller.signal },
            records, profile, duration,
            artifacts: { 'profile.mjs': profileModule, 'raw-profile.json': rawProfile }, audioDecoder: decoder,
          });
          const id = randomUUID();
          let publication, closed = false;
          const prepared = currentJob.result.then(() => {
            publication = native.prepare(request, id);
          });
          return {
            id, prepared,
            bind: (role, current) => publication.bind(role, current),
            verify: (role, binding, proof) => publication.verify(role, binding, proof),
            release: (current, dispatch) => publication.release(current, dispatch),
            async retire() {
              controller.abort();
              closed = await currentJob.close();
              return closed && (unsupported || mode === 'continuous');
            },
            async reconcileClose() {
              closed = await currentJob.close();
              return closed && closureVisible;
            },
            resourcesClosed: () => closed,
          };
        },
      } });
      await r.command('host', 'confirm');
      await r.command('guest', 'confirm');
      await r.importSource();
      const settle = async (role, condition) => {
        for (let tries = 0; tries < 100; tries++) {
          const view = await r.observe(role);
          if (condition(view.playback)) return view;
          await setTimeout(20);
        }
        assert.fail('Room did not settle for ' + mode);
      };
      if (mode === 'continuous') {
        const hostView = await settle('host', state => state.phase === 'receiving');
        const guestView = await r.observe('guest');
        assert.equal(native.publications.length, 1);
        const [publication] = native.publications;
        for (const [role, view] of [['host', hostView], ['guest', guestView]]) {
          assert.equal((await r.command(role, 'ready', r.report(view.playback.receiver, 'ready'))).status, 200);
        }
        await publication.releaseEntered.promise;
        publication.dispatchAllowed.resolve();
        publication.receipt.resolve(true);
        await settle('guest', state => state.phase === 'playing');
        return;
      }
      await settle('host', state => state.phase !== 'preparing' && job !== undefined);
      if (unsupported) await settle('host', state => !state.retiring);
      for (const role of ['host', 'guest']) {
        const view = await r.observe(role);
        assert.equal(view.status, 'ready');
        assert.equal(view.attempt, r.room.attempt);
        assert.equal(view.error, null);
        assert.equal(view.mediaUrl, null);
        assert.equal(view.playback.unsupportedSource, unsupported);
        assert.equal(view.playback.publication, undefined);
        assert.equal((await r.command(role, 'confirm')).status, 409);
      }
      assert.equal(native.publications.length, 0);
      if (!unsupported) {
        await settle('host', state => state.retiring && state.failure === 'cleanup');
        closureVisible = true;
        await settle('host', state => !state.retiring && state.failure === 'unavailable');
        assert.equal((await r.command('host', 'confirm')).status, 200);
        assert.equal(preparations, 2);
        await job.result.catch(() => {});
      }
    });
  }
});

test('RTC retirement fence clears only for late exact evidence for the retired publication', async t => {
  const r = await setupOpening(t, { retireExactly: false });
  await r.command('host', 'confirm');
  await r.command('guest', 'confirm');
  await r.importSource();
  const [previous] = await r.prepare();
  await r.command('host', 'cancel');

  async function stillFenced(publication) {
    const state = (await r.observe('host')).playback;
    assert.equal(state.retiring, true);
    assert.equal(state.failure, 'cleanup');
    assert.equal((await r.command('host', 'confirm', { revision: state.revision })).status, 409);
    assert.equal(publication.retirements, 1);
  }

  await stillFenced(previous); // Resources are closed, but acknowledgement is unconfirmed.
  previous.exactEvidence = true;
  await r.observe('host');
  const recovered = (await r.observe('host')).playback;
  assert.equal(recovered.retiring, false);
  assert.equal(recovered.failure, 'cancelled');
  for (const role of ['host', 'guest']) {
    r.current[role].playback = recovered;
    assert.equal((await r.command(role, 'confirm')).status, 200);
  }
  const [successor] = await r.prepare();
  assert.notEqual(successor.id, previous.id);
  await r.command('host', 'cancel');
  await stillFenced(successor); // The predecessor still has exact evidence.
});

for (const trigger of ['takeover', 'lease expiry']) {
  test('RTC ' + trigger + ' invalidates opening readiness before native Release', async t => {
    const r = await setupOpening(t);
    await r.command('host', 'confirm');
    await r.command('guest', 'confirm');
    await r.importSource();
    const [pub, hostReceiver, guestReceiver] = await r.prepare();
    await r.command('guest', 'ready', r.report(guestReceiver, 'ready'));
    const previous = r.current.guest;
    if (trigger === 'takeover') {
      const replacement = await r.open('guest');
      assert.notEqual(replacement.binding, previous.binding);
      assert.equal(replacement.playback.receiver, undefined);
      assert.equal(replacement.playback.seats.host, 'confirmed');
      assert.equal(replacement.playback.seats.guest, 'idle');
      const stale = await post(r.app, r.url + '/presence', r.guest, { binding: previous.binding });
      assert.equal(stale.status, 409);
      assert.equal((await stale.json()).playback.receiver, undefined);
    } else {
      r.advance(8001);
    }
    assert.equal((await r.command('guest', 'ready', {
      ...r.report(guestReceiver, 'ready'), binding: previous.binding, revision: previous.playback.revision,
    })).status, 409);
    assert.equal((await r.command('host', 'ready', r.report(hostReceiver, 'ready'))).status, 409);
    assert.equal(pub.releases, 0);
    assert.equal(pub.retirements, 1);
    assert.equal((await r.observe('host')).playback.receiver, undefined);
  });
}

test('single-use host enrollment survives session expiry and backend restart', async t => {
  let time = Date.now();
  const app = await setup(t, async () => { throw new ImportError('network'); }, { now: () => time });
  const redeem = enrollment => post(app, '/api/session', null, { enrollment });
  const token = issueEnrollment(app.dataDir, time);
  time += 15 * 60_000;
  assert.equal((await redeem(token)).status, 401);
  const fresh = issueEnrollment(app.dataDir, time);
  const attempts = await Promise.all([redeem(fresh), redeem(fresh)]);
  assert.deepEqual(attempts.map(result => result.status).sort(), [204, 401]);
  const [session, device] = attempts.find(result => result.ok).headers.getSetCookie().map(value => value.split(';')[0]);
  const [created, room] = await app.create(session);
  assert.equal(created, 201);
  time += 12 * 60 * 60_000;
  assert.equal((await app.request('/api/session', { cookie: session })).status, 401);
  await app.restart();
  const recovered = await app.request('/api/rooms/' + room.id, { cookie: device });
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).role, 'host');
  assert.match(recovered.headers.get('set-cookie'), /^watch_party_host=/);
  assert.equal((await app.request('/api/session')).status, 401);
});

test('anonymous requests cannot create, inspect, retry, or read media from a room', async t => {
  const app = await setup(t, async () => assert.fail('Anonymous submission started an import'));
  assert.equal((await app.create())[0], 401);
  const cookie = await app.login();
  const id = '00000000-0000-4000-8000-000000000000';
  const url = '/api/rooms/' + id;
  assert.equal((await app.request(url)).status, 401);
  assert.equal((await app.request(url + '/retry', { method: 'POST' })).status, 401);
  assert.equal((await app.request('/media/' + id + '.mp4', {
    method: 'HEAD', headers: { Range: 'bytes=0-0' },
  })).status, 404);
  assert.equal((await app.request('/api/rooms', {
    cookie, method: 'POST', body: { url: source }, headers: { Origin: 'https://example.org' },
  })).status, 403);
});

test('split HTTPS mode limits credentialed API and media access to the configured web origin', async t => {
  const publicOrigin = 'https://api-watch.example.org';
  const webOrigin = 'https://watch.example.org';
  const app = await setup(t, async () => assert.fail('Unexpected import'), { publicOrigin, webOrigin });
  const otherOrigin = 'https://other.example.org';
  const session = '/api/session';
  const preflight = origin => app.request(session, {
    method: 'OPTIONS',
    headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
  });
  const allowed = await preflight(webOrigin);
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), webOrigin);
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');
  assert.match(allowed.headers.get('access-control-allow-methods'), /POST/);
  assert.match(allowed.headers.get('access-control-allow-headers'), /Content-Type/);
  const denied = await preflight(otherOrigin);
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
  assert.equal(denied.headers.get('vary'), 'Origin');

  const loginOptions = { method: 'POST', body: { enrollment: issueEnrollment(app.dataDir) } };
  assert.equal((await app.request(session, loginOptions)).status, 403);
  const login = await app.request(session, { ...loginOptions, headers: { Origin: webOrigin } });
  assert.equal(login.status, 204);
  const setCookie = login.headers.get('set-cookie');
  assert.match(setCookie, /; HttpOnly; SameSite=Strict; Secure;/);
  assert.doesNotMatch(setCookie, /; Domain=/i);
  const cookie = setCookie.split(';')[0];
  for (const [origin, status] of [[webOrigin, 204], [otherOrigin, 403], ['null', 403]]) {
    const response = await app.request(session, { cookie, headers: { Origin: origin } });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('access-control-allow-origin'), status === 204 ? webOrigin : null);
  }
  const media = '/media/00000000-0000-4000-8000-000000000000.mp4';
  const response = await app.request(media, {
    method: 'HEAD', headers: { Origin: webOrigin, Range: 'bytes=0-0' },
  });
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('access-control-allow-origin'), webOrigin);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
});

test('supported links normalize for one create key; unsupported links fail before import', async t => {
  const jobs = [];
  const app = await setup(t, async ({ source, output }) => {
    jobs.push(source);
    await writeFile(output, 'synthetic bytes for the HTTP range protocol test');
    return 5;
  });
  const cookie = await app.login();
  for (const invalid of [
    'https://www.bilibili.com.example.org/video/BV1TDyazeEuY',
    'https://user@www.bilibili.com/video/BV1TDyazeEuY',
    'https://www.bilibili.com/video/BV1TDyazeEuY?p=0',
    'https://www.bilibili.com/video/BV1TDyazeEuY?p=1&p=2',
    'https://www.bilibili.com/bangumi/play/ep1',
  ]) {
    const [status, body] = await app.create(cookie, invalid);
    assert.equal(status, 400);
    assert.equal(body.error.code, 'invalid');
  }
  const requestId = randomUUID();
  const submissions = await Promise.all([
    app.create(cookie, source, requestId),
    app.create(cookie, 'http://m.bilibili.com/video/BV1TDyazeEuY/?p=01&share_source=copy_web', requestId),
    app.create(cookie, source + '?p=1#t=12', requestId),
  ]);
  assert.deepEqual(submissions.map(([status]) => status).sort(), [200, 200, 201]);
  const id = submissions[0][1].id;
  for (const [, room] of submissions) {
    assert.equal(room.id, id);
  }
  assert.equal((await app.status(cookie, id, 'ready')).part, 1);
  assert.deepEqual(jobs, [{ bvid: 'BV1TDyazeEuY', part: 1 }]);

  const [, repeat] = await app.create(cookie, 'http://m.bilibili.com/video/BV1TDyazeEuY/?p=01');
  assert.notEqual(repeat.id, id);
  assert.equal((await app.status(cookie, repeat.id, 'ready')).duration, 5);
  assert.equal(jobs.length, 1, 'a deliberate repeat uses the prepared local source');

  assert.equal((await app.create(cookie, source + '?p=2', requestId))[0], 409);
  const [status, otherPart] = await app.create(cookie, source + '?p=2');
  assert.equal(status, 201);
  assert.notEqual(otherPart.id, id);
  assert.equal((await app.status(cookie, otherPart.id, 'ready')).part, 2);
  assert.deepEqual(jobs.map(job => job.part), [1, 2]);
});

function post(app, path, cookie, body) {
  return app.request(path, { method: 'POST', cookie, body });
}

const pairingPath = '/api/pairing';
const guestEntry = pairingPath + '/entry';

async function issuePairing(app, host) {
  const response = await post(app, pairingPath, host, { action: 'invite' });
  assert.equal(response.status, 200);
  return (await response.json()).token;
}

function guestCookie(response) {
  const [cookie] = response.headers.getSetCookie();
  assert.match(cookie, /; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
  return cookie.split(';')[0];
}

async function approvePairing(app, host, previousCookie) {
  const response = await post(app, guestEntry, previousCookie, {
    token: await issuePairing(app, host), attemptId: randomUUID(),
  });
  assert.equal(response.status, 200);
  const { state, requestId } = await response.json();
  assert.equal(state, 'pending');
  assert.equal((await post(app, pairingPath, host, { action: 'approve', requestId })).status, 200);
  return guestCookie(response);
}

test('Pairing authorizes one browser, persists across restart, and revokes every paired Room', async t => {
  const app = await setup(t, async ({ output }) => {
    await writeFile(output, 'synthetic protected source');
    return 15;
  });
  let host = await app.login();
  assert.equal((await app.request('/pair')).status, 200);
  const [, earlierUnassigned] = await app.create(host);
  const [, room] = await app.create(host);
  const roomPath = '/api/rooms/' + room.id;
  for (const body of [{ url: source }, { url: source, requestId: null }, { url: source, requestId: 'invalid' }]) {
    assert.equal((await post(app, '/api/paired-rooms', host, body)).status, 400);
  }
  assert.equal((await post(app, pairingPath, null, { action: 'invite' })).status, 401);
  const redeem = { token: await issuePairing(app, host), attemptId: randomUUID() };
  const pending = await post(app, guestEntry, null, redeem);
  assert.equal(pending.status, 200);
  const guest = guestCookie(pending);
  const { requestId } = await pending.json();
  const replay = await post(app, guestEntry, null, redeem);
  assert.equal(guestCookie(replay), guest);
  assert.deepEqual(await replay.json(), { state: 'pending', requestId });
  for (const invalid of [{}, { ...redeem, attemptId: randomUUID() }]) {
    const other = await post(app, guestEntry, null, invalid);
    assert.equal(other.status, invalid.attemptId ? 409 : 400);
    assert.equal(other.headers.get('set-cookie'), null);
  }
  assert.equal((await post(app, pairingPath, guest, { action: 'approve', requestId })).status, 401);
  assert.equal((await app.request(roomPath, { cookie: guest })).status, 401);
  assert.equal((await post(app, pairingPath, host, { action: 'approve', requestId })).status, 200);
  for (const cookie of [null, guest]) {
    const create = { url: source, requestId: randomUUID() };
    assert.equal((await post(app, '/api/paired-rooms', cookie, create)).status, 401);
    assert.equal((await post(app, pairingPath, cookie, { action: 'approve', requestId })).status, 401);
    assert.equal((await post(app, pairingPath, cookie, { action: 'revoke' })).status, 401);
  }
  assert.equal((await post(app, pairingPath, host, { action: 'invite' })).status, 409);
  assert.equal((await post(app, roomPath + '/invitation', host, { action: 'generate' })).status, 404);

  const getEntry = cookie => app.request(guestEntry, { cookie }).then(response => response.json());
  assert.deepEqual(await getEntry(), { state: 'unpaired' });
  assert.deepEqual(await getEntry(guest), { state: 'paired', roomId: room.id });
  assert.equal((await app.request('/api/rooms/' + earlierUnassigned.id, { cookie: guest })).status, 401);
  const ready = await app.status(host, room.id, 'ready');
  assert.equal(ready.mediaUrl, null);
  const media = '/media/' + room.id + '.mp4';
  assert.equal((await app.request(media)).status, 404);
  assert.equal((await app.request(media, { cookie: guest })).status, 404);
  assert.equal((await post(app, roomPath + '/playback', guest, {})).status, 404);

  await app.restart();
  host = await app.login();
  assert.deepEqual(await getEntry(guest), { state: 'paired', roomId: room.id });
  const [, latest] = await app.create(host);
  assert.notEqual(latest.id, room.id);
  assert.deepEqual(await getEntry(guest), { state: 'paired', roomId: latest.id });
  const guestClaim = { tabId: randomUUID(), pageId: randomUUID(), generation: 1 };
  const old = await (await post(app, roomPath + '/open', guest, guestClaim)).json();
  assert.equal(old.id, room.id);
  assert.equal(old.role, 'guest');
  assert.equal(old.presence.guest, true);
  assert.equal((await post(app, pairingPath, host, { action: 'revoke' })).status, 200);
  assert.deepEqual(await getEntry(guest), { state: 'unpaired' });
  assert.equal((await post(app, roomPath + '/presence', guest, { binding: old.binding })).status, 401);
  assert.equal((await post(app, '/api/rooms/' + latest.id + '/open', guest, guestClaim)).status, 401);
  assert.equal((await app.request(roomPath, { cookie: host }).then(response => response.json())).presence.guest, false);

  const newGuest = await approvePairing(app, host, guest);
  assert.deepEqual(await getEntry(guest), { state: 'unpaired' });
  assert.deepEqual(await getEntry(newGuest), { state: 'paired', roomId: null });
  for (const id of [room.id, latest.id]) {
    const prior = '/api/rooms/' + id;
    assert.equal((await app.request(prior, { cookie: newGuest })).status, 401);
    assert.equal((await post(app, prior + '/open', newGuest, guestClaim)).status, 401);
    assert.equal((await post(app, prior + '/presence', newGuest, { binding: old.binding })).status, 401);
  }
  const [, next] = await app.create(host);
  assert.deepEqual(await getEntry(newGuest), { state: 'paired', roomId: next.id });
  assert.equal((await app.request('/api/rooms/' + next.id, { cookie: newGuest })).status, 200);
});

test('Watch Room retry keys keep the latest entry and leave occupied older Rooms accessible', async t => {
  const app = await setup(t, async ({ output }) => {
    await writeFile(output, 'synthetic movie');
    return 30;
  });
  const host = await app.login();
  const guest = await approvePairing(app, host);
  const entry = () => app.request(guestEntry, { cookie: guest }).then(response => response.json());
  assert.deepEqual(await entry(), { state: 'paired', roomId: null });

  const requestId = randomUUID();
  const submissions = await Promise.all([app.create(host, source, requestId), app.create(host, source, requestId)]);
  assert.deepEqual(submissions.map(([status]) => status).sort(), [200, 201]);
  const oldId = submissions[0][1].id;
  assert.equal(submissions[1][1].id, oldId);
  const oldPath = '/api/rooms/' + oldId;
  const old = await (await post(app, oldPath + '/open', guest, {
    tabId: randomUUID(), pageId: randomUUID(), generation: 1,
  })).json();
  assert.equal(old.presence.guest, true);
  const [created, latest] = await app.create(host, source);
  assert.equal(created, 201);
  assert.notEqual(latest.id, oldId);
  assert.equal((await entry()).roomId, latest.id);
  assert.equal((await app.create(host, source + '?p=2', requestId))[0], 409);
  assert.equal((await app.create(host, source, requestId))[1].id, oldId);
  assert.equal((await entry()).roomId, latest.id);
  const heartbeat = await post(app, oldPath + '/presence', guest, { binding: old.binding });
  assert.equal(heartbeat.status, 200);
  assert.equal((await heartbeat.json()).id, oldId);
  await app.restart();
  assert.equal((await app.create(await app.login(), source, requestId))[1].id, oldId);
  assert.equal((await entry()).roomId, latest.id);
});

test('retired Room endpoints cannot create a viewing or redeem a historical invitation', async t => {
  const id = randomUUID();
  const token = 'a'.repeat(64);
  const app = await setup(t, async ({ output }) => {
    await writeFile(output, 'synthetic movie');
    return 5;
  }, {
    prepareData(dataDir) {
      const db = new DatabaseSync(join(dataDir, 'rooms.sqlite'));
      try {
        db.exec(`
          CREATE TABLE rooms (
            id TEXT PRIMARY KEY, bvid TEXT NOT NULL, part INTEGER NOT NULL, title TEXT, partTitle TEXT,
            status TEXT NOT NULL DEFAULT 'queued', attempt INTEGER NOT NULL DEFAULT 1, error TEXT,
            duration REAL, UNIQUE (bvid, part)
          );
          CREATE TABLE invitations (
            roomId TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
            token TEXT NOT NULL,
            expiresAt INTEGER NOT NULL
          );
        `);
        db.prepare("INSERT INTO rooms (id, bvid, part, status) VALUES (?, ?, 1, 'failed')")
          .run(id, 'BV1TDyazeEuY');
        db.prepare('INSERT INTO invitations VALUES (?, ?, ?)').run(id, token, Date.now() + 60_000);
      } finally {
        db.close();
      }
    },
  });
  const host = await app.login();
  const legacyPath = '/api/rooms/' + id;
  assert.equal((await app.submit(host))[0], 404);
  assert.equal((await app.request('/invite/' + id)).status, 404);
  assert.equal((await app.request(legacyPath, { cookie: host })).status, 404);
  assert.equal((await post(app, legacyPath + '/approve', host, { requestId: randomUUID() })).status, 404);
  assert.equal((await post(app, legacyPath + '/invitation', host, { action: 'generate' })).status, 404);
  const redemption = await post(app, legacyPath + '/join', null, { token });
  assert.equal(redemption.ok, false);
  assert.equal(redemption.headers.get('set-cookie'), null);
});

test('Watch Room refresh fences stale pages and presence works before import is ready', async t => {
  let time = 1000;
  let imports = 0;
  const importing = Promise.withResolvers();
  const failImport = Promise.withResolvers();
  const app = await setup(t, async ({ update, output, signal }) => {
    update({ title: 'Synthetic film', partTitle: 'First part' });
    if (++imports === 1) {
      importing.resolve();
      await Promise.race([failImport.promise, setTimeout(30_000, undefined, { signal, ref: false })]);
      throw new ImportError('network');
    }
    await writeFile(output, 'synthetic movie');
    return 30;
  }, { now: () => time });
  const host = await app.login();
  const guest = await approvePairing(app, host);
  const [, room] = await app.create(host);
  const path = '/api/rooms/' + room.id;
  await importing.promise;
  const open = (cookie, claim) => post(app, path + '/open', cookie, claim);
  const renew = (cookie, binding) => post(app, path + '/presence', cookie, { binding });

  const seats = [];
  for (const cookie of [host, guest]) {
    const first = { tabId: randomUUID(), pageId: randomUUID(), generation: 1 };
    const old = await (await open(cookie, first)).json();
    assert.equal(old.status, 'downloading');
    assert.equal(old.title, 'Synthetic film');
    assert.equal((await (await open(cookie, first)).json()).binding, old.binding);
    const next = { ...first, pageId: randomUUID(), generation: 2 };
    const current = await (await open(cookie, next)).json();
    assert.equal(current.id, room.id);
    assert.notEqual(current.binding, old.binding);
    assert.equal((await open(cookie, first)).status, 409);
    assert.equal((await renew(cookie, old.binding)).status, 409);
    seats.push({ first, next, old, current });
  }
  const [hostSeat, guestSeat] = seats;
  assert.deepEqual(guestSeat.current.presence, { host: true, guest: true });
  time += 7000;
  assert.equal((await renew(null, guestSeat.current.binding)).status, 401);
  assert.equal((await renew(guest, guestSeat.old.binding)).status, 409);
  assert.equal((await renew(host, hostSeat.current.binding)).status, 200);
  time += 1100;
  const read = await app.request(path, { cookie: host });
  assert.deepEqual((await read.json()).presence, { host: true, guest: false });
  const returning = await renew(guest, guestSeat.current.binding);
  assert.deepEqual((await returning.json()).presence, { host: true, guest: true });

  failImport.resolve();
  const failed = await app.status(host, room.id, 'failed');
  assert.equal(failed.error.code, 'network');
  const retry = (cookie, binding) => post(app, path + '/retry', cookie, { binding, attempt: failed.attempt });
  assert.equal((await retry(guest, guestSeat.current.binding)).status, 403);
  assert.equal((await retry(host, hostSeat.old.binding)).status, 409);
  const retries = await Promise.all([retry(host, hostSeat.current.binding), retry(host, hostSeat.current.binding)]);
  for (const response of retries) assert.equal((await response.json()).id, room.id);
  const ready = await app.status(host, room.id, 'ready');
  assert.equal(ready.attempt, failed.attempt + 1);
  assert.equal(ready.duration, 30);
  assert.equal(imports, 2);

  const otherTab = { tabId: randomUUID(), pageId: randomUUID(), generation: 1 };
  const guestTakeover = await (await open(guest, otherTab)).json();
  await app.restart();
  const recoveredHost = await app.login();
  const readAfterRestart = await app.request(path, { cookie: recoveredHost });
  assert.deepEqual((await readAfterRestart.json()).presence, { host: false, guest: false });
  assert.equal((await renew(recoveredHost, hostSeat.old.binding)).status, 409);
  assert.equal((await open(recoveredHost, hostSeat.first)).status, 409);
  assert.equal((await renew(guest, guestSeat.current.binding)).status, 409);
  assert.equal((await open(guest, guestSeat.next)).status, 409);
  assert.equal((await renew(guest, guestTakeover.binding)).status, 200);
  assert.equal((await (await open(recoveredHost, hostSeat.next)).json()).binding, hostSeat.current.binding);
  const refreshed = await (await open(guest, { ...otherTab, pageId: randomUUID(), generation: 2 })).json();
  assert.notEqual(refreshed.binding, guestTakeover.binding);
  assert.deepEqual(refreshed.presence, { host: true, guest: true });
});

test('replaying an old retry after a fast failure does not start another attempt', async t => {
  let attempts = 0;
  const importer = createImporter({ fetch: async () => {
    attempts++;
    return new Response(null, { status: 503 });
  } });
  const app = await setup(t, importer);
  const cookie = await app.login();
  const [, room] = await app.create(cookie);
  const failed = await app.status(cookie, room.id, 'failed');
  const path = '/api/rooms/' + room.id + '/retry';
  const seat = await (await post(app, '/api/rooms/' + room.id + '/open', cookie,
    { tabId: randomUUID(), pageId: randomUUID(), generation: 1 })).json();
  const repeat = { cookie, method: 'POST', body: { attempt: failed.attempt, binding: seat.binding } };
  assert.equal((await app.request(path, repeat)).status, 200);
  const nextFailure = await app.status(cookie, room.id, 'failed');
  assert.equal(nextFailure.attempt, failed.attempt + 1);
  const replay = await app.request(path, repeat);
  assert.equal((await replay.json()).status, 'failed');
  assert.equal(attempts, 2);
});

test('public access, missing part, and unsupported format have distinct actionable statuses', async t => {
  const options = [
    ['access', 1, () => ({ code: -403 })],
    ['part', 2, () => ({ code: 0, data: { title: '验收影片', pages: [{ page: 1, cid: 123 }] } })],
    ['format', 1, url => ({ code: 0, data: url.pathname.endsWith('/view')
      ? { title: '验收影片', pages: [{ page: 1, cid: 123, duration: 818 }] }
      : { dash: { video: [{ id: 32, codecs: 'hvc1.1.6.L120.90' }] } },
    })],
    ['access', 1, url => ({ code: 0, data: url.pathname.endsWith('/view')
      ? { title: '验收影片', pages: [{ page: 1, cid: 123, duration: 818 }] }
      : { is_preview: 1, timelength: 60_000 },
    })],
  ];
  for (const [index, [code, part, respond]] of options.entries()) {
    await t.test(code + ' ' + (index + 1), async t => {
      const app = await setup(t, createImporter({ fetch: async url => Response.json(respond(url)) }));
      const cookie = await app.login();
      const [, room] = await app.create(cookie, source + '?p=' + part);
      const failed = await app.status(cookie, room.id, 'failed');
      assert.equal(failed.error.code, code);
      assert.ok(failed.error.message);
      assert.equal(failed.mediaUrl, null);
    });
  }
});

test('media download tries backup URLs and distinguishes a refusal from a transient error', async t => {
  for (const [backupStatus, expected] of [[404, 'access'], [503, 'network']]) {
    await t.test(expected, async t => {
      const attempted = [];
      const importer = createImporter({ fetch: async url => {
        if (url.pathname.endsWith('/view')) {
          return Response.json({ code: 0, data: {
            title: '验收影片', pages: [{ page: 1, cid: 123, duration: 818 }],
          } });
        }
        if (url.pathname.endsWith('/playurl')) {
          return Response.json({ code: 0, data: { dash: {
            video: [{
              id: 32, codecs: 'avc1.64001f',
              baseUrl: 'https://cdn.bilivideo.com/primary',
              backupUrl: ['https://cdn.bilivideo.com/backup'],
            }],
            audio: [{ codecs: 'mp4a.40.2' }],
          } } });
        }
        attempted.push(url.pathname);
        return new Response(null, { status: url.pathname === '/primary' ? 403 : backupStatus });
      } });
      const app = await setup(t, importer);
      const cookie = await app.login();
      const [, room] = await app.create(cookie);
      const failed = await app.status(cookie, room.id, 'failed');
      assert.deepEqual(attempted, ['/primary', '/backup']);
      assert.equal(failed.error.code, expected);
      assert.equal(failed.mediaUrl, null);
    });
  }
});

test('media import requests full byte ranges and skips incomplete tracks', async t => {
  const workDir = await mkdtemp(join(tmpdir(), 'watch-media-range-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const attempted = [];
  const response = (body, range) => new Response(body, {
    status: 206, headers: { 'Content-Range': range },
  });
  const importer = createImporter({ ffmpeg: 'false', fetch: async (url, options) => {
    if (url.pathname.endsWith('/view')) {
      return Response.json({ code: 0, data: {
        title: '验收影片', pages: [{ page: 1, cid: 123, duration: 4 }],
      } });
    }
    if (url.pathname.endsWith('/playurl')) {
      return Response.json({ code: 0, data: { dash: {
        video: [{
          id: 32, codecs: 'avc1.64001f',
          baseUrl: 'https://cdn.bilivideo.com/partial',
          backupUrl: [
            'https://other.akamaized.net/unrelated',
            'https://upos-hz-mirrorakam.akamaized.net/truncated',
            'https://cdn.bilivideo.com/video',
          ],
        }],
        audio: [{ codecs: 'mp4a.40.2', baseUrl: 'https://upos-hz-mirrorakam.akamaized.net/audio' }],
      } } });
    }
    attempted.push(url.pathname);
    if (options.headers.Range !== 'bytes=0-') return new Response(null, { status: 567 });
    if (url.pathname === '/partial') return response('ab', 'bytes 0-1/4');
    if (url.pathname === '/truncated') return response('abc', 'bytes 0-3/4');
    if (url.pathname === '/video') return response('abcd', 'bytes 0-3/4');
    if (url.pathname === '/audio') return response('xyz', 'bytes 0-2/3');
    assert.fail('Untrusted CDN requested');
  } });
  // Stop at FFmpeg so the fixture can assert exactly which bytes reached it.
  await assert.rejects(importer({
    source: { bvid: 'BV1TDyazeEuY', part: 1 }, workDir, output: join(workDir, 'ready.mp4'),
    update() {}, signal: new AbortController().signal,
  }), { code: 'processing' });
  assert.deepEqual(attempted, ['/partial', '/truncated', '/video', '/audio']);
  assert.equal(await readFile(join(workDir, 'video.m4s'), 'utf8'), 'abcd');
  assert.equal(await readFile(join(workDir, 'audio.m4s'), 'utf8'), 'xyz');
});
