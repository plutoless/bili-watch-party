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
import { publicTracks } from './public-bv-fixtures.mjs';
import { startServer } from '../src/server.js';

const roleToken = link => link.split('#')[1];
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
  function request(path, { token, method = 'GET', body, headers } = {}) {
    return fetch(app.localOrigin + path, {
      method,
      headers: {
        ...(token && { Authorization: 'Bearer ' + token }),
        ...(method === 'POST' && { Origin: app.origin, 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }
  async function create(url = source, requestId = randomUUID()) {
    const response = await request('/api/rooms', { method: 'POST', body: { url, requestId } });
    return [response.status, await response.json()];
  }
  async function status(token, id, expected) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await request('/api/rooms/' + id, { token });
      assert.equal(response.status, 200);
      const room = await response.json();
      if (room.status === expected) return room;
      await setTimeout(20);
    }
    assert.fail('Room did not reach ' + expected);
  }
  return {
    request, create, status,
    pendingChat(path, token, fields) {
      const gate = Promise.withResolvers();
      const request = fetch(app.localOrigin + path + '/chat', {
        method: 'POST', duplex: 'half',
        headers: { Authorization: 'Bearer ' + token, Origin: app.origin, 'Content-Type': 'application/json' },
        body: new ReadableStream({ start(controller) {
          controller.enqueue(Buffer.from('{'));
          gate.promise.then(() => {
            controller.enqueue(Buffer.from(JSON.stringify(fields).slice(1)));
            controller.close();
          });
        } }),
      });
      return async () => { gate.resolve(); return (await request).status; };
    },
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

test('both Room links report only the current processing measurement across retries and refresh', async t => {
  const calls = [];
  const app = await setup(t, async ({ update, signal }) => {
    const gate = Promise.withResolvers();
    calls.push({ update, gate });
    await Promise.race([gate.promise, setTimeout(10_000, undefined, { signal, ref: false })]);
    throw new ImportError('network');
  });
  const [, room] = await app.create();
  const tokens = [room.managementLink, room.viewingLink].map(roleToken);
  const host = tokens[0];
  await app.status(host, room.id, 'downloading');
  const snapshot = async (stage, percent, download) => {
    for (const token of tokens) {
      const view = await app.status(token, room.id, stage);
      assert.equal(view.processingPercent, percent);
      assert.deepEqual(view.download, download);
    }
  };
  const download = { kind: 'movie', receivedBytes: 1250000, totalBytes: 5000000, bytesPerSecond: 500000 };
  calls[0].update({ status: 'downloading', readDownload: () => download });
  await snapshot('downloading', undefined, download);
  calls[0].update({ status: 'preparing', processingPercent: 42 });
  await snapshot('preparing', 42);
  calls[0].update({ status: 'downloading' });
  await snapshot('downloading', undefined);
  const url = '/api/rooms/' + room.id;
  const initial = await (await post(app, url + '/open', host, {
    tabId: randomUUID(), pageId: randomUUID(), generation: 1,
  })).json();
  const move = { attempt: initial.attempt, turn: initial.popcorn.turn, lane: 0 };
  assert.equal((await post(app, url + '/popcorn', host, { ...move, binding: initial.binding })).status, 200);
  calls[0].gate.resolve();
  await app.status(host, room.id, 'failed');
  const { binding } = initial;
  assert.equal((await post(app, url + '/popcorn', host, { ...move, binding })).status, 409);
  await post(app, url + '/retry', host, { binding, attempt: 1 });
  await app.status(host, room.id, 'downloading');
  const retried = await (await post(app, url + '/presence', host, { binding })).json();
  assert.equal(retried.popcorn.phase, 'idle');
  assert.notEqual(retried.popcorn.turn, move.turn);
  assert.equal((await post(app, url + '/popcorn', host, { ...move, binding })).status, 409);
  calls[0].update({ status: 'downloading', readDownload: () => download });
  await snapshot('downloading', undefined);
  calls[1].update({ status: 'preparing' });
  calls[0].update({ status: 'preparing', processingPercent: 87 });
  await snapshot('preparing', undefined);
  calls[1].gate.resolve();
});

test('both Room links see publishing while the validated import is being installed', async t => {
  const installing = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const importer = Object.assign(async ({ output }) => {
    await writeFile(output, 'synthetic source');
    return 3;
  }, { async inspectDimensions() {
    installing.resolve();
    await finish.promise;
    return { width: 1280, height: 720 };
  } });
  const app = await setup(t, importer);
  const [, room] = await app.create();
  await installing.promise;
  try {
    for (const token of [room.managementLink, room.viewingLink].map(roleToken)) {
      const current = await app.status(token, room.id, 'publishing');
      assert.equal(current.processingPercent, undefined);
    }
  } finally { finish.resolve(); }
  await app.status(roleToken(room.viewingLink), room.id, 'ready');
});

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
        renewAudience(role, binding, current) {
          assert.ok(current());
          assert.equal(binding, credentials.get(role));
          return 'renewed-for-' + role;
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
  retireExactly, supportsDuration, controls, privateStore, diagnoseInterruption, repairPlayback, repairTiming, canRepairTiming = async () => true, media = openingMedia(retireExactly, controls),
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
  const rtcMedia = { ...media, supportsDuration, participant: (channel, uid) => ({ channel, uid, token: randomUUID() }) };
  let imports = 0;
  const app = await setup(t, Object.assign(async ({ output, update, signal }) => {
    imports++;
    update({ title: 'Synthetic opening' });
    importing.resolve();
    await Promise.race([finishImport.promise, setTimeout(30_000, undefined, { signal, ref: false })]);
    await writeFile(output, 'private synthetic source');
    return 30;
  }, { diagnoseInterruption, repairPlayback, repairTiming, canRepairTiming }), { rtcMedia, privateStore, now: () => time, scheduleRoomDeadline });
  const [, room] = await app.create();
  const host = roleToken(room.managementLink);
  const guest = roleToken(room.viewingLink);
  const url = '/api/rooms/' + room.id;
  await importing.promise;
  const current = {};
  const tokens = { host, guest };
  const open = async (role, token = tokens[role], page = { tabId: randomUUID(), pageId: randomUUID(), generation: 1 }) => {
    tokens[role] = token;
    const response = await post(app, url + '/open', token, { ...page, takeover: true });
    assert.equal(response.status, 200);
    return current[role] = await response.json();
  };
  const observe = async role => {
    const response = await post(app, url + '/presence', tokens[role], { binding: current[role].binding });
    assert.equal(response.status, 200);
    return response.json();
  };
  const command = (role, action, fields = {}) => post(app, url + '/playback', tokens[role], {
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
    advance, current, get imports() { return imports; }, now: () => time,
  };
}

async function rejectedTiming(t, mode) {
  const converting = Promise.withResolvers(), finish = Promise.withResolvers();
  let jobs = 0;
  const r = await setupOpening(t, { async repairTiming(path, output, duration, signal, update) {
    jobs++;
    assert.equal(await readFile(path, 'utf8'), 'private synthetic source');
    update({ status: 'preparing', processingPercent: 42 });
    converting.resolve();
    await Promise.race([finish.promise, setTimeout(10_000, undefined, { signal, ref: false })]);
    if (mode === 'failure') throw new ImportError('format');
    await writeFile(output, 'corrected synthetic source');
    return duration;
  } });
  await r.command('host', 'confirm');
  await r.command('guest', 'confirm');
  await r.importSource();
  await r.observe('host');
  const [first] = r.rtcMedia.publications;
  first.prepared.reject(Object.assign(Error('Synthetic offset'), { code: 'unsupported-source', reason: 'delayed-aac' }));
  await setImmediate();
  const guest = await r.observe('guest');
  assert.equal(guest.repair, 'offered');
  assert.equal(guest.playback.canRepair, false);
  assert.equal((await r.observe('host')).playback.canRepair, true);
  assert.equal((await r.command('guest', 'repair')).status, 403);
  assert.equal(jobs, 0);
  for (const reply of await Promise.all([r.command('host', 'repair'), r.command('host', 'repair')])) {
    assert.equal(reply.status, 200);
  }
  await converting.promise;
  for (const role of ['host', 'guest']) {
    const current = await r.observe(role);
    assert.equal(current.status, 'preparing');
    assert.equal(current.processingPercent, 42);
    assert.deepEqual(current.playback.seats, { host: 'confirmed', guest: 'confirmed' });
  }
  assert.equal(r.imports, 1);
  assert.equal(jobs, 1);
  return { r, first, finish: finish.resolve, jobs: () => jobs };
}

test('replacement during repair cannot forget the other current seat is hidden', async t => {
  const { r, finish } = await rejectedTiming(t);
  await r.command('host', 'hidden', { sequence: 1 });
  await r.open('guest');
  const replacement = await r.observe('guest');
  assert.deepEqual(replacement.playback.hiddenSeats, ['host']);
  await r.command('guest', 'confirm', { revision: replacement.playback.revision });
  finish();
  await r.app.status(r.host, r.room.id, 'ready');
  await r.observe('guest');
  assert.equal(r.rtcMedia.publications.length, 1);
  const host = await r.observe('host');
  await r.command('host', 'visible', { sequence: 2, revision: host.playback.revision });
  await r.prepare();
  assert.equal(r.rtcMedia.publications.length, 2);
});

test('a confirmed AAC offset with an uncorrectable picture never offers a repair', async t => {
  const r = await setupOpening(t, { canRepairTiming: async () => false, repairTiming() { assert.fail('unexpected encode'); } });
  await r.command('host', 'confirm');
  await r.command('guest', 'confirm');
  await r.importSource();
  await r.observe('host');
  r.rtcMedia.publications[0].prepared.reject(Object.assign(Error(), { code: 'unsupported-source', reason: 'delayed-aac' }));
  await setImmediate();
  for (const role of ['host', 'guest']) {
    const view = await r.observe(role);
    assert.equal(view.repair, undefined);
    assert.equal(view.playback.canRepair, false);
  }
  assert.equal((await r.command('host', 'repair')).status, 409);
});

test('host repairs one Room in place and opens the corrected source once both receivers are ready', async t => {
  const { r, first, finish, jobs } = await rejectedTiming(t);
  finish();
  await r.app.status(r.host, r.room.id, 'ready');
  const [pub, host, guest] = await r.prepare();
  assert.equal(pub.request.startPosition, 0);
  assert.equal((await r.command('host', 'repair')).status, 200, 'lost response replay after completion');
  assert.notEqual(pub.request.source.path, first.request.source.path);
  assert.equal(await readFile(first.request.source.path, 'utf8'), 'private synthetic source');
  assert.equal(await readFile(pub.request.source.path, 'utf8'), 'corrected synthetic source');
  assert.equal((await r.observe('host')).viewingLink, r.room.viewingLink);
  await r.command('host', 'ready', r.report(host, 'ready'));
  await r.command('guest', 'permission-pending', r.report(guest, 'permission-pending'));
  assert.equal(pub.releases, 0);
  assert.equal((await r.command('guest', 'ready', r.report(guest, 'ready'))).status, 409);
  await r.command('guest', 'gesture-ready', r.report(guest, 'gesture-ready'));
  await pub.releaseEntered.promise;
  pub.dispatchAllowed.resolve();
  pub.receipt.resolve(true);
  assert.equal((await r.observe('guest')).playback.phase, 'playing');
  assert.equal(pub.releases, 1);
  assert.equal(first.releases, 0);
  assert.equal(r.imports, 1);
  assert.equal(jobs(), 1);
});

for (const mode of ['hidden', 'cancel', 'takeover', 'failure', 'expired', 'refused-again']) {
  test('in-place repair respects ' + mode + ' before a new shared opening', async t => {
    const { r, finish, jobs } = await rejectedTiming(t, mode);
    const oldGuest = r.current.guest;
    if (mode === 'hidden') assert.equal((await r.command('guest', 'hidden', { sequence: 1 })).status, 200);
    if (mode === 'cancel') assert.equal((await r.command('host', 'cancel')).status, 200);
    if (mode === 'takeover') await r.open('guest');
    if (mode === 'expired') r.advance(24 * 60 * 60_000);
    finish();
    const status = mode === 'failure' ? 'failed' : mode === 'expired' ? 'expired' : 'ready';
    await r.app.status(r.host, r.room.id, status);
    const current = await r.observe('guest');
    if (mode === 'failure') {
      assert.equal(current.error.code, 'repair-failed');
      assert.equal(current.error.retryable, false);
      await r.app.restart();
      assert.equal((await r.open('host')).error.code, 'repair-failed');
    }
    if (mode === 'takeover') {
      assert.deepEqual(current.playback.seats, { host: 'confirmed', guest: 'idle' });
      assert.equal((await r.command('guest', 'confirm', { revision: oldGuest.playback.revision, binding: oldGuest.binding })).status, 409);
    }
    if (mode === 'cancel') assert.deepEqual(current.playback.seats, { host: 'idle', guest: 'idle' });
    if (mode === 'refused-again') {
      const second = r.rtcMedia.publications[1];
      second.prepared.reject(Object.assign(Error(), { code: 'unsupported-source', reason: 'delayed-aac' }));
      await setImmediate();
      assert.equal((await r.observe('host')).playback.canRepair, false);
    } else assert.equal(r.rtcMedia.publications.length, 1);
    if (mode === 'hidden') {
      assert.deepEqual(current.playback.hiddenSeats, ['guest']);
      assert.equal((await r.command('guest', 'visible', { sequence: 2 })).status, 200);
      const [pub, host, guest] = await r.prepare();
      await r.command('host', 'ready', r.report(host, 'ready'));
      assert.equal(pub.releases, 0);
      await r.command('guest', 'ready', { ...r.report(guest, 'ready'), sequence: 3 });
      await pub.releaseEntered.promise;
      pub.dispatchAllowed.resolve();
      pub.receipt.resolve(true);
      assert.equal((await r.observe('host')).playback.phase, 'playing');
      assert.equal(pub.releases, 1);
    }
    assert.equal(r.imports, 1);
    assert.equal(jobs(), 1);
  });
}

test('first playback expires at the ready deadline on the original URL before a sweep', async t => {
  const r = await setupOpening(t);
  const retry = await leaveMessage(r);
  r.advance(3_600_000);
  await r.importSource();
  r.advance(86_400_000 - 1);
  await r.app.restart();
  assert.equal((await r.open('guest')).status, 'ready');
  const pendingRetry = r.app.pendingChat(r.url, r.guest, { ...retry, binding: r.current.guest.binding });
  r.advance(1);
  const expired = await r.app.request(r.url, { token: r.guest }).then(res => res.json());
  assert.equal(await pendingRetry(), 410);
  await assertChatErased(r, retry);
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
    await r.open('host');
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

function popcornMove(r, role, lane, board = r.current[role].popcorn, binding = r.current[role].binding) {
  return post(r.app, r.url + '/popcorn', r[role], { binding, turn: board.turn, attempt: r.room.attempt, lane });
}

test('both seats start one popcorn round without confirming playback or changing the Room', async t => {
  const r = await setupOpening(t);
  const { host, guest } = r.current;
  assert.equal(host.popcorn?.phase, 'idle');
  assert.equal(host.popcorn.turn, guest.popcorn.turn);
  const responses = await Promise.all([popcornMove(r, 'host', 0), popcornMove(r, 'guest', 1)]);
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  r.advance(900);
  const seen = await r.observe('guest');
  assert.equal(seen.popcorn.phase, 'playing');
  assert.equal(seen.popcorn.elapsed, 900);
  assert.deepEqual(seen.popcorn.lanes, [0, 1]);
  assert.deepEqual(seen.playback.seats, { host: 'idle', guest: 'idle' });
  assert.equal(r.rtcMedia.publications.length, 0);
  await r.importSource();
  assert.equal((await r.observe('host')).popcorn, undefined);
  assert.equal((await popcornMove(r, 'guest', 0)).status, 409);
});

test('popcorn settles each wave once, floors the score and starts a clean replay only on fresh input', async t => {
  const r = await setupOpening(t);
  const play = async (role, lane, board) => {
    const response = await popcornMove(r, role, lane, board);
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await r.command('host', 'confirm')).status, 200);
  let board = await play('host', 0);
  async function catchWave(host, guest) {
    const wave = board.waves[0];
    for (const [index, catchIt] of [host, guest].entries()) {
      if (catchIt === undefined) continue;
      const { lane } = wave.items[index];
      await play(index === 0 ? 'host' : 'guest', catchIt ? lane : 1 - lane);
    }
    r.advance(wave.at - board.elapsed);
    board = (await r.observe('host')).popcorn;
    assert.equal((await r.observe('guest')).popcorn.points, board.points);
  }
  assert.equal(board.waves[0].items[0].kind, 'corn');
  await catchWave(true);
  assert.equal(board.points, 1, 'idle guest does not catch');
  assert.equal(board.waves[0].items[0].kind, 'burn');
  await catchWave(true);
  assert.equal(board.points, 0);
  assert.equal(board.waves[0].items[0].kind, 'gold');
  await catchWave(true);
  assert.equal(board.points, 1, 'one gold star');
  assert.equal(board.pairs, 0);
  await catchWave(false, true);
  assert.equal(board.points, 0, 'late guest catches a burnt kernel');
  while (board.waves[0].items[0].kind !== 'gold') await catchWave(false, false);
  await catchWave(true, true);
  assert.equal(board.points, 5);
  assert.equal(board.pairs, 1);
  while (board.waves.length) await catchWave(false, false);
  r.advance(29999 - board.elapsed);
  assert.equal((await r.observe('guest')).popcorn.phase, 'playing');
  r.advance(1);
  const outcome = await r.observe('host');
  assert.deepEqual(outcome.playback.seats, { host: 'confirmed', guest: 'idle' });
  const finished = outcome.popcorn;
  assert.equal(finished.phase, 'finished');
  assert.equal(finished.points, 5);
  assert.equal(finished.pairs, 1);
  assert.equal((await popcornMove(r, 'guest', 1)).status, 409, 'last round cannot start another');
  const replay = await play('host', 1, finished);
  assert.deepEqual(replay.lanes, [1, null]);
  // The guest missed the results screen while the host started a new round.
  const late = await r.observe('guest');
  assert.deepEqual(late.popcorn.previous, { points: 5, pairs: 1 });
  assert.deepEqual(late.playback.seats, { host: 'confirmed', guest: 'idle' });
  assert.equal(replay.points, 0);
  assert.equal(replay.pairs, 0);
  assert.equal(replay.elapsed, 0);
  await r.importSource();
});

test('only the current seat can play or sync popcorn, without extending the seat lease', async t => {
  const r = await setupOpening(t);
  const first = r.current.host;
  assert.equal((await popcornMove(r, 'host', 2)).status, 400);
  assert.equal((await popcornMove(r, 'host', 0, first.popcorn, r.current.guest.binding)).status, 409);
  const started = await (await popcornMove(r, 'host', 1)).json();
  const replacement = await r.open('host');
  assert.equal(replacement.popcorn.turn, started.turn);
  assert.deepEqual(replacement.popcorn.lanes, [1, null]);
  assert.equal((await popcornMove(r, 'host', 0, first.popcorn, first.binding)).status, 409);
  const [, other] = await r.app.create();
  assert.equal((await post(r.app, '/api/rooms/' + other.id + '/popcorn', r.host, {
    binding: replacement.binding, turn: started.turn, lane: 0, attempt: 1,
  })).status, 401);
  r.advance(7500);
  const sync = await popcornMove(r, 'host', undefined);
  assert.equal(sync.status, 200);
  assert.deepEqual((await sync.json()).lanes, [1, null]);
  r.advance(500);
  assert.equal((await popcornMove(r, 'host', 0)).status, 409);
  await r.importSource();
});

for (const first of ['host', 'guest']) {
  test('RTC opening records ' + first + ' intent during import and waits for both current receivers', async t => {
    const r = await setupOpening(t);
    const other = first === 'host' ? 'guest' : 'host';
    assert.equal((await r.command(first, 'confirm')).status, 200);
    assert.equal((await popcornMove(r, other, 1)).status, 200);
    assert.deepEqual((await r.observe(other)).playback.seats, { [first]: 'confirmed', [other]: 'idle' });
    assert.equal((await r.command(other, 'confirm')).status, 200);
    assert.equal(r.rtcMedia.publications.length, 0);

    await r.importSource();
    const [pub, hostReceiver, guestReceiver] = await r.prepare();
    assert.notEqual(hostReceiver.rtc.token, guestReceiver.rtc.token);
    const path = '/media/' + r.room.id + '.mp4';
    assert.equal((await r.app.request(path, { token: r.host })).status, 404);
    assert.equal((await r.app.request(path, { token: r.guest })).status, 404);
    assert.equal((await post(r.app, r.url + '/presence', null, { binding: r.current.guest.binding })).status, 401);
    const read = await r.app.request(r.url, { token: r.guest }).then(res => res.json());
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
});

async function releaseControlledRoom(t, { enabled = true, retireExactly, privateStore, ...options } = {}) {
  const operations = [];
  const completions = new Map();
  const r = await setupOpening(t, { ...options, retireExactly, privateStore, controls: enabled ? publication => {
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

for (const role of ['host', 'guest']) {
  test('explicit ' + role + ' takeover preserves the other receiver and acknowledged playback', async t => {
    const r = await releaseControlledRoom(t);
    const peer = role === 'host' ? 'guest' : 'host';
    const original = r.current[role].binding;
    const other = (await r.observe(peer)).playback;
    const page = { tabId: randomUUID(), pageId: randomUUID(), generation: 1 };
    const preview = await post(r.app, r.url + '/open', r[role], page);
    assert.equal(preview.status, 409);
    assert.deepEqual(await preview.json(), { occupied: true, role });
    assert.equal((await r.command(role, 'pause', r.fields(r.playing))).status, 200);
    const pause = r.operations[0];
    pause.reply.resolve({ operation: pause.operation, outcome: 'applied', position: 7, playing: false });
    const next = await r.open(role, r[role], page);
    assert.notEqual(next.binding, original);
    const problem = r.report(next.playback.receiver, 'audience-renewal-failed');
    assert.equal((await r.command(role, problem.action, problem)).status, 200);
    assert.equal((await r.observe(peer)).playback.error.code, 'rtc-service');
    assert.equal((await r.observe(peer)).playback.canRetryAudience, false);
    assert.equal((await r.observe(role)).playback.canRetryAudience, true);
    assert.equal((await r.command(role, 'audience-renewed', { ...problem, action: 'audience-renewed' })).status, 200);
    assert.equal((await r.observe(peer)).playback.error, undefined);
    const renew = r.report(next.playback.receiver, 'renew');
    assert.equal((await r.command(role, 'renew', { ...renew, binding: original })).status, 409);
    assert.deepEqual(await (await r.command(role, 'renew', renew)).json(), { token: 'renewed-for-' + role });
    assert.equal((await r.command(peer, 'renew', renew)).status, 409);
    assert.equal(next.playback.phase, 'paused');
    assert.equal(next.playback.control.position, 7);
    assert.equal(next.playback.publication, other.publication);
    const after = (await r.observe(peer)).playback;
    assert.ok(after.receiver.proof === other.receiver.proof);
    assert.equal((await r.command(role, 'play', { ...r.fields(next.playback), binding: original })).status, 409);
    assert.equal((await post(r.app, r.url + '/presence', r[role], { binding: original })).status, 409);
    assert.equal((await r.command(role, 'play', r.fields(next.playback))).status, 200);
    assert.equal(r.pub.retirements, 0);
  });
}

test('a refused replacement binding is visible to both seats until the current seat reattaches', async t => {
  const r = await releaseControlledRoom(t);
  const issuance = r.pub.nextBinding = Promise.withResolvers();
  await r.open('guest');
  issuance.reject(new Error('fixture refusal'));
  await setImmediate();
  const host = (await r.observe('host')).playback;
  assert.deepEqual(host.audienceFailures, ['guest']);
  assert.equal(host.canRetryAudience, false);
  assert.equal(host.phase, 'playing');
  const guest = (await r.observe('guest')).playback;
  assert.equal(guest.canRetryAudience, true);
  assert.ok(guest.receiver);
  const report = r.report(guest.receiver, 'audience-renewed');
  assert.equal((await r.command('guest', report.action, report)).status, 200);
  assert.equal((await r.observe('host')).playback.error, undefined);
});

for (const phase of ['playing', 'paused']) {
  test(`expiry of a waiting sibling preserves the same ${phase} RTC Publication and local file`, async t => {
    const r = await setupOpening(t, { controls: () => ({
      completion: new Promise(() => {}),
      execute: async operation => ({ operation, outcome: 'applied', position: 7, playing: false }),
    }) });
    await r.importSource();
    const [, sibling] = await r.app.create();
    await r.app.status(roleToken(sibling.managementLink), sibling.id, 'ready');
    assert.equal((await readdir(join(r.app.dataDir, 'paired', 'media'))).length, 1);
    r.advance(86_400_000 - 1);
    await r.open('host');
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
    assert.equal((await r.app.request('/api/rooms/' + sibling.id, { token: roleToken(sibling.viewingLink) }).then(res => res.json())).status, 'expired');
    const after = (await r.observe('guest')).playback;
    assert.equal(after.phase, phase);
    assert.equal(after.publication, pub.id);
    assert.equal(pub.retirements, 0);
    assert.equal(await readFile(pub.request.source.path, 'utf8'), 'private synthetic source');
  });
}

test('cutover retires legacy Rooms, Pairings and create retries once and retains the source', async t => {
  const app = await setup(t, async ({ output }) => { await writeFile(output, 'synthetic media'); return 30; });
  const requestId = randomUUID();
  const [, legacy] = await app.create(source, requestId);
  await app.status(roleToken(legacy.managementLink), legacy.id, 'ready');
  const media = join(app.dataDir, 'paired', 'media');
  const [file] = await readdir(media);
  await app.restart(dataDir => {
    const db = new DatabaseSync(join(dataDir, 'rooms.sqlite'));
    try {
      db.exec(`DROP TABLE room_links;
        CREATE TABLE pairing (singleton INTEGER PRIMARY KEY, requestId TEXT, approved INTEGER);
        INSERT INTO pairing VALUES (1, 'synthetic-request', 1);
        UPDATE paired_rooms SET pairingId = 'synthetic-request';`);
    } finally { db.close(); }
  });
  const old = await app.request('/api/rooms/' + legacy.id, { headers: { Cookie: 'watch_party_device=synthetic' } });
  assert.equal(old.status, 401);
  assert.equal((await app.request('/api/pairing/entry')).status, 404);
  assert.equal((await post(app, '/api/session', null, { enrollment: 'synthetic' })).status, 404);
  assert.equal(await readFile(join(media, file), 'utf8'), 'synthetic media');
  const [status, fresh] = await app.create(source, requestId);
  assert.equal(status, 201);
  assert.notEqual(fresh.id, legacy.id);
  await app.restart();
  assert.equal((await app.request('/api/rooms/' + fresh.id, { token: roleToken(fresh.managementLink) })).status, 200);
  assert.equal((await app.request('/api/rooms/' + fresh.id, { token: roleToken(legacy.managementLink) })).status, 401);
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
  const [, other] = await r.app.create(source + '?p=01');
  assert.notEqual(other.id, r.room.id);
  await r.app.status(roleToken(other.managementLink), other.id, 'ready');
  const url = '/api/rooms/' + other.id;
  for (const token of [roleToken(other.managementLink), roleToken(other.viewingLink)]) {
    const { binding, playback } = await (await post(r.app, url + '/open', token, {
      tabId: randomUUID(), pageId: randomUUID(), generation: 1,
    })).json();
    assert.equal((await post(r.app, url + '/playback', token, {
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
  const retry = await leaveMessage(r);
  assert.equal(parked.playback.phase, 'parked');
  await r.app.restart();
  r.advance(24 * 60 * 60_000 - 1);
  const host = await r.open('host');
  assert.equal((await (await chat(r, 'host')).json()).messages.length, 1);
  assert.equal(host.id, r.room.id);
  assert.equal(host.playback.savedPosition, 7);
  assert.equal(host.playback.canResume, true);
  assert.equal((await r.command('host', 'resume', { binding: parked.binding })).status, 409);
  assert.equal((await post(r.app, r.url + '/playback', null, {
    action: 'resume', binding: host.binding, revision: host.playback.revision,
  })).status, 401);
  const pendingRetry = r.app.pendingChat(r.url, r.guest, { ...retry, binding: r.current.guest.binding });
  r.advance(1);
  assert.equal((await r.command('host', 'resume')).status, 409);
  const guest = await r.open('guest');
  assert.equal(await pendingRetry(), 410);
  await assertChatErased(r, retry);
  assert.equal(guest.playback.phase, 'expired');
  assert.equal(guest.playback.savedPosition, undefined);
  assert.equal((await r.observe('host')).playback.phase, 'expired');
  assert.equal(r.rtcMedia.publications.length, 1);
});

async function prepareResumeBeforeCutoff(t) {
  const r = await parkControlledRoom(t);
  r.advance(24 * 60 * 60_000 - 1_000);
  const host = await r.open('host');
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

test('RTC controls acknowledge shared commands across refresh and rebind a paused guest', async t => {
  const r = await releaseControlledRoom(t);
  const fields = r.fields(r.playing);
  for (const action of ['pause', 'play', 'seek', 'end']) {
    const input = action === 'seek' ? { ...fields, position: 12 } : fields;
    if (action === 'end') assert.equal((await r.command('guest', action, input)).status, 403);
    const body = { ...input, action, binding: r.current.host.binding };
    assert.equal((await post(r.app, r.url + '/playback', null, body)).status, 401, action);
  }
  assert.equal(r.operations.length, 0);
  const accepted = await r.command('guest', 'pause', fields);
  assert.equal(accepted.status, 200);
  const pending = (await accepted.json()).playback;
  assert.equal(pending.phase, 'playing');
  assert.equal(pending.control.pending, 'pause');
  assert.equal((await r.command('guest', 'pause', fields)).status, 200);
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
  await r.observe('guest');
  const seekResponse = await r.command('guest', 'seek', { ...r.fields(paused), position: 12 });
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
  assert.equal((await r.command('guest', 'play', r.fields(guest.playback))).status, 200);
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

test('RTC End fences an outstanding command and keeps the newer Room intact', async t => {
  const r = await releaseControlledRoom(t);
  const retry = await leaveMessage(r);
  assert.equal((await r.command('host', 'pause', r.fields(r.playing))).status, 200);
  const [, newer] = await r.app.create();
  const old = await r.observe('guest');
  assert.equal(old.playback.publication, r.pub.id);
  assert.equal(r.pub.retirements, 0);
  const pendingRetry = r.app.pendingChat(r.url, r.guest, { ...retry, binding: r.current.guest.binding });
  const end = r.fields(old.playback);
  assert.equal((await r.command('host', 'end', end)).status, 200);
  assert.equal((await r.command('host', 'pause', r.fields(r.playing))).status, 409);
  const pause = r.operations[0];
  assert.equal(pause.current(), false);
  pause.reply.resolve({ operation: pause.operation, outcome: 'applied', position: 4, playing: false });
  r.completion.resolve({ publication: r.pub.id, outcome: 'finished', position: 30 });
  assert.equal((await r.command('host', 'end', end)).status, 200);
  const ended = await r.open('guest');
  assert.equal(await pendingRetry(), 410);
  await assertChatErased(r, retry);
  assert.equal(ended.playbackTerminal, 'ended');
  assert.equal(ended.playback.phase, 'ended');
  assert.equal(ended.playback.receiver, undefined);
  assert.equal(r.pub.retirements, 1);
  const entry = await r.app.request('/api/rooms/' + newer.id, { token: roleToken(newer.viewingLink) });
  assert.equal((await entry.json()).id, newer.id);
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
    assert.equal(state.playbackTerminal, outcome === 'finished' ? outcome : undefined);
    assert.equal(state.playback.phase, outcome === 'finished' ? outcome : 'parked');
    if (outcome === 'failed') assert.equal(state.playback.savedPosition, 0);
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
  const retry = await leaveMessage(r);
  const path = r.pub.request.source.path;
  const pendingRetry = r.app.pendingChat(r.url, r.guest, { ...retry, binding: r.current.guest.binding });
  r.completion.resolve({ publication: r.pub.id, outcome: 'finished', position: 30 });
  assert.equal((await r.open('guest')).playbackTerminal, 'finished');
  assert.equal(await pendingRetry(), 410);
  await assertChatErased(r, retry);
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
  assert.equal((await r.command('guest', 'pause', fields)).status, 200);
  const pause = r.operations[0];
  pause.reply.resolve({ operation: pause.operation, outcome: 'unconfirmed' });
  const current = (await r.observe('guest')).playback;
  assert.equal(current.phase, 'playing');
  assert.equal(current.control.position, 0);
  assert.equal(current.control.failure, 'unconfirmed');
  assert.equal((await r.command('guest', 'pause', fields)).status, 200);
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
  assert.equal(state.playback.phase, 'parked');
  assert.equal(state.playback.savedPosition, 20);
  assert.equal(state.playback.canRepair, false);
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
  assert.deepEqual((await r.observe('host')).playback.permissionSeats, ['guest']);
  await r.command('guest', 'allow', { publication: expired.id });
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

for (const [code, permanent, observed, cachedImport] of [
  ['frame-rate', true, { frameRate: '24/1' }], ['resolution', true, { width: 640, height: 480 }],
  ['missing-tracks', true, undefined, true], ['access', false, undefined, true],
  ['timing', true], ['aspect-orientation', true], ['codec', true], ['missing-tracks', true], ['rtc-service', false], ['unknown', false],
]) {
  test('RTC source rejection preserves import and distinguishes ' + code + (cachedImport ? ' from cached import' : ''), async t => {
    const r = await setupOpening(t);
    await r.command('host', 'confirm');
    await r.command('guest', 'confirm');
    await r.importSource();
    await r.observe('host');
    const [pub] = r.rtcMedia.publications;
    pub.prepared.reject(cachedImport ? new ImportError(code) : Object.assign(new Error('Synthetic preparation failure'),
      permanent ? { code: 'unsupported-source', reason: code, observed, stderr: '/private/path' } : { code }));
    await setImmediate();
    const view = await r.observe('host');
    assert.equal(view.status, 'ready');
    assert.equal(view.mediaUrl, null);
    assert.equal(view.playback.unsupportedSource, permanent);
    const guest = await r.observe('guest');
    assert.equal(guest.status, 'ready');
    assert.equal(guest.playback.unsupportedSource, permanent);
    assert.equal(view.playback.canRepair, false);
    assert.equal((await r.command('host', 'repair')).status, 409);
    assert.equal(view.playback.error.code, code);
    assert.equal(view.playback.error.retryable, !permanent);
    assert.deepEqual(view.playback.error.observed, observed);
    assert.deepEqual(guest.playback.error, view.playback.error);
    assert.equal(JSON.stringify(guest).includes('/private/path'), false);
    assert.equal(guest.playback.failure, view.playback.failure);
    assert.equal((await r.command('host', 'confirm')).status, permanent ? 409 : 200);
  });
}

test('the opening profile distinguishes a correctable delayed AAC start from other timing refusals', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rtc-offset-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  publicTracks(dir, ['native', '852x480', '30'], 3);
  const profile = { name: 'decoded-source-x64', publisherInput: 'decoded-fd', width: 852, height: 480, videoCodec: 'h264' };
  const contract = join(dir, 'raw-profile.json');
  await writeFile(contract, JSON.stringify({ version: 1, name: profile.name, sourceFrameRates: ['30/1'], sampleAspects: ['1:1'] }));
  for (const [track, offset, expected] of [['audio', '0.12', 'delayed-aac'], ['video', '0.12', 'timing'], ['audio', '5', 'timing']]) {
    const path = join(dir, track + offset + '.mp4');
    const shifted = which => track === which ? ['-itsoffset', offset] : [];
    const mux = spawnSync('ffmpeg', ['-v', 'error', ...shifted('video'), '-i', join(dir, 'sample.mp4'),
      ...shifted('audio'), '-i', join(dir, 'sound.m4a'), '-map', '0:v', '-map', '1:a', '-c', 'copy', path]);
    assert.equal(mux.status, 0);
    const job = startRtcProfile({ profile, artifacts: { 'raw-profile.json': contract }, classifyOnly: true,
      input: { mediaPath: path, sourceIdentity: openingSourceIdentity(path), signal: new AbortController().signal } });
    await assert.rejects(job.result, { code: 'unsupported-source', reason: expected });
    assert.equal(await job.close(), true);
  }
});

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
      async function expirePreparation() {
        // Keep both seats occupied and drive the Room's clock through the
        // grant even though the real decoder subprocess is still blocked.
        r.advance(5000);
        for (const role of ['host', 'guest']) await r.observe(role);
        r.advance(5000);
      }
      if (mode === 'timeout') {
        await settle('host', state => state.phase === 'preparing' && job !== undefined);
        await expirePreparation();
      }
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
        if (mode === 'timeout') await expirePreparation();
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

test('public creation grants separate reusable links scoped to one Room', async t => {
  const app = await setup(t, async ({ output }) => { await writeFile(output, 'synthetic'); return 5; });
  const create = async () => {
    const response = await post(app, '/api/rooms', null, { url: source, requestId: randomUUID() });
    assert.equal(response.status, 201);
    return response.json();
  };
  const a = await create();
  const b = await create();
  const token = link => new URL(link, 'https://example.test').hash.slice(1);
  assert.equal(new Set([a.managementLink, a.viewingLink, b.managementLink, b.viewingLink].map(token)).size, 4);
  const read = (id, link) => app.request('/api/rooms/' + id, {
    headers: link && { Authorization: 'Bearer ' + token(link) },
  });
  for (const room of [a, b]) {
    const manager = await (await read(room.id, room.managementLink)).json();
    assert.equal(manager.role, 'host');
    assert.ok(manager.viewingLink === room.viewingLink);
    const viewer = await (await read(room.id, room.viewingLink)).json();
    assert.equal(viewer.role, 'guest');
    assert.equal(JSON.stringify(viewer).includes(token(room.managementLink)), false);
    assert.equal((await read(room.id)).status, 401);
  }
  assert.equal((await read(b.id, a.managementLink)).status, 401);
  await app.restart();
  assert.equal((await read(a.id, a.viewingLink)).status, 200);
});

test('anonymous requests cannot inspect, retry, or read media from a room', async t => {
  const app = await setup(t, async () => assert.fail('Anonymous submission started an import'));
  const id = '00000000-0000-4000-8000-000000000000';
  const url = '/api/rooms/' + id;
  assert.equal((await app.request(url)).status, 401);
  assert.equal((await app.request(url + '/retry', { method: 'POST' })).status, 401);
  assert.equal((await app.request('/media/' + id + '.mp4', {
    method: 'HEAD', headers: { Range: 'bytes=0-0' },
  })).status, 404);
  assert.equal((await app.request('/api/rooms', {
    method: 'POST', body: { url: source }, headers: { Origin: 'https://example.org' },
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

  assert.match(allowed.headers.get('access-control-allow-headers'), /Authorization/);
  assert.equal((await app.request('/api/rooms', { method: 'POST', body: {} })).status, 403);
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
  for (const invalid of [
    'https://www.bilibili.com.example.org/video/BV1TDyazeEuY',
    'https://user@www.bilibili.com/video/BV1TDyazeEuY',
    'https://www.bilibili.com/video/BV1TDyazeEuY?p=0',
    'https://www.bilibili.com/video/BV1TDyazeEuY?p=1&p=2',
    'https://www.bilibili.com/bangumi/play/ep1',
  ]) {
    const [status, body] = await app.create(invalid);
    assert.equal(status, 400);
    assert.equal(body.error.code, 'invalid');
  }
  const requestId = randomUUID();
  const submissions = await Promise.all([
    app.create(source, requestId),
    app.create('http://m.bilibili.com/video/BV1TDyazeEuY/?p=01&share_source=copy_web', requestId),
    app.create(source + '?p=1#t=12', requestId),
  ]);
  assert.deepEqual(submissions.map(([status]) => status).sort(), [200, 200, 201]);
  const id = submissions[0][1].id;
  const token = roleToken(submissions[0][1].managementLink);
  for (const [, room] of submissions) {
    assert.equal(room.id, id);
  }
  assert.equal((await app.status(token, id, 'ready')).part, 1);
  assert.deepEqual(jobs, [{ bvid: 'BV1TDyazeEuY', part: 1 }]);

  const [, repeat] = await app.create('http://m.bilibili.com/video/BV1TDyazeEuY/?p=01');
  assert.notEqual(repeat.id, id);
  assert.equal((await app.status(roleToken(repeat.managementLink), repeat.id, 'ready')).duration, 5);
  assert.equal(jobs.length, 1, 'a deliberate repeat uses the prepared local source');

  assert.equal((await app.create(source + '?p=2', requestId))[0], 409);
  const [status, otherPart] = await app.create(source + '?p=2');
  assert.equal(status, 201);
  assert.notEqual(otherPart.id, id);
  assert.equal((await app.status(roleToken(otherPart.managementLink), otherPart.id, 'ready')).part, 2);
  assert.deepEqual(jobs.map(job => job.part), [1, 2]);
});

function post(app, path, token, body) {
  return app.request(path, { method: 'POST', token, body });
}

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
  const [, room] = await app.create();
  const host = roleToken(room.managementLink);
  const guest = roleToken(room.viewingLink);
  const path = '/api/rooms/' + room.id;
  await importing.promise;
  const open = (token, claim) => post(app, path + '/open', token, claim);
  const renew = (token, binding) => post(app, path + '/presence', token, { binding });

  const seats = [];
  for (const token of [host, guest]) {
    const first = { tabId: randomUUID(), pageId: randomUUID(), generation: 1 };
    const old = await (await open(token, first)).json();
    assert.equal(old.status, 'downloading');
    assert.equal(old.title, 'Synthetic film');
    assert.equal((await (await open(token, first)).json()).binding, old.binding);
    const next = { ...first, pageId: randomUUID(), generation: 2 };
    assert.equal((await open(token, next)).status, 409);
    assert.equal((await renew(token, old.binding)).status, 200);
    const current = await (await open(token, { ...next, takeover: true })).json();
    assert.equal(current.id, room.id);
    assert.notEqual(current.binding, old.binding);
    assert.equal((await open(token, first)).status, 409);
    assert.equal((await renew(token, old.binding)).status, 409);
    seats.push({ first, next, old, current });
  }
  const [hostSeat, guestSeat] = seats;
  assert.deepEqual(guestSeat.current.presence, { host: true, guest: true });
  time += 7000;
  assert.equal((await renew(null, guestSeat.current.binding)).status, 401);
  assert.equal((await renew(guest, guestSeat.old.binding)).status, 409);
  assert.equal((await renew(host, hostSeat.current.binding)).status, 200);
  time += 1100;
  const read = await app.request(path, { token: host });
  assert.deepEqual((await read.json()).presence, { host: true, guest: false });
  const returning = await renew(guest, guestSeat.current.binding);
  assert.deepEqual((await returning.json()).presence, { host: true, guest: true });

  failImport.resolve();
  const failed = await app.status(host, room.id, 'failed');
  assert.equal(failed.error.code, 'network');
  const retry = (token, binding) => post(app, path + '/retry', token, { binding, attempt: failed.attempt });
  assert.equal((await retry(guest, guestSeat.current.binding)).status, 403);
  assert.equal((await retry(host, hostSeat.old.binding)).status, 409);
  const retries = await Promise.all([retry(host, hostSeat.current.binding), retry(host, hostSeat.current.binding)]);
  for (const response of retries) assert.equal((await response.json()).id, room.id);
  const ready = await app.status(host, room.id, 'ready');
  assert.equal(ready.attempt, failed.attempt + 1);
  assert.equal(ready.duration, 30);
  assert.equal(imports, 2);

  const otherTab = { tabId: randomUUID(), pageId: randomUUID(), generation: 1 };
  const guestTakeover = await (await open(guest, { ...otherTab, takeover: true })).json();
  await app.restart();
  const recoveredHost = host;
  const readAfterRestart = await app.request(path, { token: recoveredHost });
  assert.deepEqual((await readAfterRestart.json()).presence, { host: false, guest: false });
  assert.equal((await renew(recoveredHost, hostSeat.old.binding)).status, 409);
  assert.equal((await open(recoveredHost, hostSeat.first)).status, 409);
  assert.equal((await renew(guest, guestSeat.current.binding)).status, 409);
  assert.equal((await open(guest, guestSeat.next)).status, 409);
  assert.equal((await renew(guest, guestTakeover.binding)).status, 200);
  assert.equal((await (await open(recoveredHost, hostSeat.next)).json()).binding, hostSeat.current.binding);
  const refreshed = await (await open(guest, { ...otherTab, pageId: randomUUID(), generation: 2, takeover: true })).json();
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
  const [, room] = await app.create();
  const failed = await app.status(roleToken(room.managementLink), room.id, 'failed');
  const token = roleToken(room.managementLink);
  const path = '/api/rooms/' + room.id + '/retry';
  const seat = await (await post(app, '/api/rooms/' + room.id + '/open', token,
    { tabId: randomUUID(), pageId: randomUUID(), generation: 1 })).json();
  const repeat = { token, method: 'POST', body: { attempt: failed.attempt, binding: seat.binding } };
  assert.equal((await app.request(path, repeat)).status, 200);
  const nextFailure = await app.status(roleToken(room.managementLink), room.id, 'failed');
  assert.equal(nextFailure.attempt, failed.attempt + 1);
  const replay = await app.request(path, repeat);
  assert.equal((await replay.json()).status, 'failed');
  assert.equal(attempts, 2);
});

test('public access, missing part, and unsupported format have distinct actionable statuses', async t => {
  const options = [
    ['access', 1, () => ({ code: -403 })],
    ['part', 2, () => ({ code: 0, data: { title: '验收影片', pages: [{ page: 1, cid: 123 }] } })],
    ['codec', 1, url => ({ code: 0, data: url.pathname.endsWith('/view')
      ? { title: 'Synthetic', pages: [{ page: 1, cid: 123, duration: 818 }] }
      : { dash: { video: [{ codecs: 'theora' }], audio: [{ codecs: 'mp4a.40.2' }] } } })],
    ['missing-tracks', 1, url => ({ code: 0, data: url.pathname.endsWith('/view')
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
      const [, room] = await app.create(source + '?p=' + part);
      const failed = await app.status(roleToken(room.managementLink), room.id, 'failed');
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
      const [, room] = await app.create();
      const failed = await app.status(roleToken(room.managementLink), room.id, 'failed');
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
  const probe = join(workDir, 'probe');
  await writeFile(probe, `#!${process.execPath}
console.log(JSON.stringify({ streams: [{ codec_type: process.argv.some(arg => arg.endsWith('audio.m4s')) ? 'audio' : 'video', duration: '4' }] }));
`, { mode: 0o700 });
  const importer = createImporter({ ffmpeg: 'false', ffprobe: probe, fetch: async (url, options) => {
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

test('public part conversion is shared by concurrent Rooms and a new Room after restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'room-dash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { importer, downloads } = publicTracks(dir, ['portrait', '480x852', '25']);
  const media = openingMedia();
  const app = await setup(t, importer, { rtcMedia: media });
  const create = async () => (await app.create(source + '?p=2'))[1];
  const rooms = await Promise.all([create(), create()]);
  const ready = room => app.status(roleToken(room.managementLink), room.id, 'ready');
  await Promise.all(rooms.map(ready));
  assert.deepEqual(downloads, ['/selected-video', '/selected-audio']);
  await app.restart();
  rooms.push(await create());
  await ready(rooms[2]);
  for (const room of rooms) {
    const url = '/api/rooms/' + room.id;
    for (const link of [room.managementLink, room.viewingLink]) {
      const token = roleToken(link);
      const state = await (await post(app, url + '/open', token,
        { tabId: randomUUID(), pageId: randomUUID(), generation: 1 })).json();
      const result = await post(app, url + '/playback', token,
        { action: 'confirm', revision: state.playback.revision, binding: state.binding });
      assert.equal(result.status, 200);
      assert.equal((await result.json()).playback.error, undefined);
    }
    const pub = media.publications.at(-1);
    pub.prepared.resolve();
    assert.equal(pub.request.source.duration, 1);
  }
  assert.equal(media.publications.length, 3);
  assert.equal(new Set(media.publications.map(pub => pub.request.source.path)).size, 1);
  assert.equal(downloads.length, 2);
  await t.waitFor(async () => {
    assert.deepEqual(await readdir(join(app.dataDir, 'paired/work')), []);
  });
});

test('an oversized public track fails both Room views and cleans the private import directory', async t => {
  const importer = createImporter({ fetch: async url => {
    if (url.pathname.endsWith('/view')) return Response.json({ code: 0, data: { title: 'Limit',
      pages: [{ page: 1, cid: 123, duration: 30 }] } });
    if (url.pathname.endsWith('/playurl')) return Response.json({ code: 0, data: { dash: {
      video: [{ id: 32, codecs: 'avc1.42', baseUrl: 'https://public.bilivideo.com/video' }],
      audio: [{ codecs: 'mp4a.40.2', baseUrl: 'https://public.bilivideo.com/audio' }],
    } } });
    return new Response('x', { headers: { 'Content-Length': String(512 * 1024 * 1024 + 1) } });
  } });
  const app = await setup(t, importer);
  const [, room] = await app.create();
  for (const link of [room.managementLink, room.viewingLink]) {
    const failed = await app.status(roleToken(link), room.id, 'failed');
    assert.equal(failed.error.code, 'limit');
    assert.equal(failed.error.retryable, false);
  }
  await t.waitFor(async () => {
    assert.deepEqual(await readdir(join(app.dataDir, 'paired/work')), []);
  });
  assert.deepEqual(await readdir(join(app.dataDir, 'paired/media')), []);
});

test('a new host page can qualify on explicit Resume after the previous page switched tabs', async t => {
  const r = await setupOpening(t, { retireExactly: (park, pub) =>
    park ? { publication: pub.id, position: 7, stoppedAt: r.now() } : true });
  await r.command('host', 'confirm');
  await r.command('guest', 'confirm');
  await r.importSource();
  const [old, oldHost, oldGuest] = await r.prepare();
  assert.equal((await r.command('host', 'hidden', { sequence: 3 })).status, 200);
  assert.equal((await r.command('host', 'visible', { sequence: 4 })).status, 200);
  assert.equal((await r.command('host', 'ready', r.report(oldHost, 'ready'))).status, 409);
  assert.equal((await r.command('guest', 'ready', r.report(oldGuest, 'ready'))).status, 409);
  assert.equal(old.releases, 0);
  const [first, host, guest] = await r.prepare();
  await r.command('host', 'ready', { ...r.report(host, 'ready'), sequence: 5 });
  await r.command('guest', 'ready', r.report(guest, 'ready'));
  await first.releaseEntered.promise;
  first.dispatchAllowed.resolve();
  first.receipt.resolve(true);
  assert.equal((await r.observe('host')).playback.phase, 'playing');
  r.advance(68_000);
  await setImmediate();
  assert.equal((await r.open('host')).playback.phase, 'parked');
  assert.equal((await r.command('host', 'resume')).status, 200);
  await r.open('guest');
  await r.command('guest', 'confirm');
  const [replacement, fresh] = await r.prepare();
  const revision = (await r.observe('host')).playback.revision;
  assert.equal(replacement.request.startPosition, 7);
  assert.equal((await r.command('host', 'media-pending', {
    ...r.report(fresh, 'media-pending'), sequence: 1, revision,
  })).status, 200);
  assert.equal((await r.command('host', 'ready', {
    ...r.report(fresh, 'ready'), sequence: 2, revision,
  })).status, 200);
  assert.equal(replacement.releases, 0);
});


test('an interrupted Publication requires a verified repair plan, consent and fresh seats', async t => {
  let repairs = 0;
  const r = await releaseControlledRoom(t, {
    async diagnoseInterruption() { return '480p'; },
    async repairPlayback(path, output, duration, _signal, _progress, plan) {
      assert.equal(plan, '480p');
      assert.equal(await readFile(path, 'utf8'), 'private synthetic source');
      if (++repairs === 1) throw new Error('temporary encoder failure');
      await writeFile(output, 'validated room-private copy');
      return duration;
    },
  });
  const original = await leaveMessage(r);
  r.completion.resolve({ publication: r.pub.id, outcome: 'failed', reason: 'decoder', position: 7.25 });
  const host = await r.open('host');
  const guest = await r.open('guest');
  assert.equal(host.playback.savedPosition, 7.25);
  assert.equal(host.playback.resumeUntil, r.now() + 86_400_000);
  assert.equal(guest.playback.canRepair, false);
  assert.equal((await r.command('guest', 'repair-480p')).status, 403);
  assert.equal((await r.command('host', 'repair')).status, 409);
  assert.equal((await r.command('host', 'resume')).status, 409);
  assert.equal(repairs, 0);
  const waitState = async state => {
    for (let i = 0; i < 80; i++) {
      const view = await r.observe('host');
      if (view.repair === state) return view;
      await setTimeout(5);
    }
    assert.fail('did not reach ' + state);
  };
  await waitState('offered');
  assert.equal((await r.command('host', 'repair-480p')).status, 200);
  const retry = await waitState('retry');
  assert.equal(retry.playback.savedPosition, 7.25);
  r.advance(3000);
  assert.equal((await r.command('host', 'repair-480p', { revision: retry.playback.revision })).status, 200);
  const ready = await waitState('complete');
  assert.equal(ready.playback.resumeUntil, host.playback.resumeUntil);
  assert.equal(ready.playback.canResume, true);
  assert.equal(repairs, 2);
  assert.equal((await r.command('host', 'resume', { revision: ready.playback.revision })).status, 200);
  assert.equal(r.rtcMedia.publications.length, 1);
  const nextGuest = await r.open('guest');
  assert.equal((await r.command('guest', 'confirm', { revision: nextGuest.playback.revision })).status, 200);
  await r.observe('guest');
  const history = await (await chat(r, 'guest')).json();
  assert.deepEqual(history.messages.map(m => m.clientId), [original.clientId]);
  assert.equal(r.rtcMedia.publications[1].request.startPosition, 7.25);
});

for (const cause of ['pacer-or-sender', 'ambiguous-decoder', 'unrecoverable', 'connection']) {
  test('an interruption retains both links and gates repair for ' + cause, async t => {
    let checks = 0;
    const r = await releaseControlledRoom(t, {
      async diagnoseInterruption() { checks++; return cause === 'unrecoverable' ? 'irreparable' : 'original'; },
      repairPlayback() { assert.fail('no repair is authorized'); },
    });
    await leaveMessage(r);
    r.advance(3_000);
    if (cause === 'connection') r.pub.request.onLoss({ code: 'rtc-connection-interrupted' });
    else r.completion.resolve({ publication: r.pub.id, outcome: 'failed', position: 2.75,
      reason: cause === 'pacer-or-sender' ? cause : 'decoder' });
    const host = await r.open('host');
    const guest = await r.open('guest');
    assert.equal(host.playback.savedPosition, cause === 'connection' ? 0 : 2.75);
    assert.equal(guest.playback.savedPosition, host.playback.savedPosition);
    assert.equal(host.playback.canRepair, false);
    assert.equal((await r.command('host', 'repair')).status, 409);
    assert.equal(checks, Number(['ambiguous-decoder','unrecoverable'].includes(cause)));
    await r.app.restart();
    const restored = await r.open('host');
    assert.equal((await (await chat(r, 'host')).json()).messages.length, 1);
    assert.equal(restored.playback.resumeUntil, host.playback.resumeUntil);
    assert.equal(restored.playback.canResume, cause !== 'unrecoverable');
    r.advance(86_400_000);
    const expired = await r.open('guest');
    assert.equal(expired.playback.phase, 'expired');
    assert.equal((await r.command('host', 'resume')).status, 409);
  });
}

for (const stop of ['end', 'expire']) {
  test('a repair finishing after host ' + stop + ' cannot switch the Room source', async t => {
    const entered = Promise.withResolvers(), finish = Promise.withResolvers();
    const r = await releaseControlledRoom(t, {
      async diagnoseInterruption() { return 'audio'; },
      async repairPlayback(_path, output, duration) {
        entered.resolve();
        await finish.promise;
        await writeFile(output, 'late candidate');
        return duration;
      },
    });
    r.completion.resolve({ publication: r.pub.id, outcome: 'failed', position: 3, reason: 'decoder' });
    const interrupted = await r.open('host');
    assert.equal((await r.command('host', 'repair')).status, 200);
    try {
      await entered.promise;
      if (stop === 'end') {
        const view = await r.open('host');
        assert.equal((await r.command('host', 'end-interruption', { revision: view.playback.revision })).status, 200);
      } else r.advance(interrupted.playback.resumeUntil - r.now());
    } finally { finish.resolve(); }
    await r.app.restart();
    const view = await r.open('guest');
    assert.equal(view.playback.phase, stop === 'end' ? 'ended' : 'expired');
    assert.equal(view.playback.canRepair, false);
    assert.equal(r.imports, 1);
  });
}


test('a declined 480p offer preserves the confirmed color defect until explicit consent', async t => {
  const plans = [];
  const r = await releaseControlledRoom(t, {
    async diagnoseInterruption() { return 'color'; },
    async repairPlayback(_path, output, duration, _signal, _progress, plan) {
      plans.push(plan);
      if (plan === 'color') throw Object.assign(new Error('original-quality candidate outside profile'), { code: 'needs-480p' });
      await writeFile(output, 'normalized color at 480p');
      return duration;
    },
  });
  r.completion.resolve({ publication: r.pub.id, outcome: 'failed', position: 5, reason: 'decoder' });
  await r.open('host');
  assert.equal((await r.command('host', 'repair')).status, 200);
  await t.waitFor(async () => (await r.open('host')).recoveryPlan === '480p');
  const offer = await r.open('host');
  assert.equal(offer.playback.savedPosition, 5);
  assert.equal((await r.command('host', 'repair')).status, 409);
  assert.deepEqual(plans, ['color']);
  await r.app.restart();
  const restored = await r.open('host');
  assert.equal(restored.playback.resumeUntil, offer.playback.resumeUntil);
  assert.equal((await r.command('host', 'repair-480p')).status, 200);
  await r.app.status(r.host, r.room.id, 'ready');
  assert.deepEqual(plans, ['color', 'color-480p']);
});

function chat(r, role, fields = {}) {
  return post(r.app, r.url + '/chat', r[role], { binding: r.current[role].binding, ...fields });
}

async function leaveMessage(r) {
  const fields = { clientId: randomUUID(), text: '开场啦 🎞️' };
  assert.equal((await chat(r, 'host', fields)).status, 200);
  return fields;
}

async function assertChatErased(r, fields) {
  const db = new DatabaseSync(join(r.app.dataDir, 'rooms.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT count(*) AS total FROM room_messages WHERE roomId=?').get(r.room.id).total, 0); }
  finally { db.close(); }
  const results = await Promise.all([{}, fields, { ...fields, clientId: randomUUID() }].map(payload => chat(r, 'host', payload)));
  assert.ok(results.every(result => result.status === 410));
}

test('Room chat follows current seats across retries, history pages, transfer and restart', async t => {
  const r = await setupOpening(t);
  r.advance(8001);
  assert.equal((await chat(r, 'host')).status, 409);
  await r.observe('host');
  const fields = await leaveMessage(r);
  const first = await (await chat(r, 'host', fields)).json();
  assert.equal(first.messages.length, 1);
  assert.equal(first.messages[0].text, fields.text);
  assert.equal(first.messages[0].role, 'host');
  assert.equal((await chat(r, 'host', { ...fields, text: 'changed' })).status, 400);
  assert.equal((await chat(r, 'host', { clientId: randomUUID(), text: 'x'.repeat(501) })).status, 400);
  for (let i = 0; i < 5; i++) await leaveMessage(r);
  assert.equal((await chat(r, 'host', { ...fields, clientId: randomUUID() })).status, 429);
  for (let i = 0; i < 27; i++) {
    r.advance(1100);
    await r.observe('host');
    await leaveMessage(r);
  }
  const old = await r.open('guest');
  const recent = await (await chat(r, 'guest')).json();
  assert.equal(recent.messages.length, 30);
  assert.equal(recent.older, true);
  const last = recent.messages.at(-1).id;
  await chat(r, 'guest', { clientId: randomUUID(), text: '🎉' });
  const earlier = await (await chat(r, 'guest', { before: recent.messages[0].id })).json();
  assert.equal(earlier.messages.length, 3);
  assert.deepEqual(earlier.messages[0], first.messages[0]);
  await r.open('guest');
  assert.equal((await chat(r, 'guest', { binding: old.binding })).status, 403);
  assert.equal((await chat(r, 'guest', { ...fields, binding: old.binding })).status, 403);
  await r.importSource();
  await r.app.restart();
  await r.open('host');
  const next = await (await chat(r, 'host', { after: last })).json();
  assert.deepEqual(next.messages.map(m => m.role), ['guest']);
  const [, sibling] = await r.app.create();
  const url = '/api/rooms/' + sibling.id;
  const token = roleToken(sibling.managementLink);
  const { binding } = await (await post(r.app, url + '/open', token, { tabId: randomUUID(), pageId: randomUUID(), generation: 1 })).json();
  assert.deepEqual((await (await post(r.app, url + '/chat', token, { binding })).json()).messages, []);
  assert.equal((await post(r.app, url + '/chat', r.host, { binding })).status, 401);
});

for (const role of ['guest', 'host']) {
  test('live sharing rotates on lease loss and fences a replaced ' + role, async t => {
    const r = await setupOpening(t);
    const peer = role === 'guest' ? 'host' : 'guest';
    const live = (seat, fields = {}) => post(r.app, r.url + '/live', r[seat],
      { binding: r.current[seat].binding, active: seat === peer, ...fields });
    const first = await (await live(peer)).json();
    assert.ok(first.grant.channel.startsWith('chat-'));
    const guest = await (await live(role)).json();
    assert.equal(guest.grant.channel, first.grant.channel);
    assert.notEqual(guest.grant.uid, first.grant.uid);
    const binding = r.current[role].binding;
    const replacing = r.open(role);
    const channel = first.grant.channel;
    for (let i = 0; i < 20; i++) {
      const reply = await (await live(peer, { channel })).json();
      if (reply.reset) break;
      await setTimeout(10);
    }
    const next = await (await live(peer, { retired: channel })).json();
    assert.notEqual(next.grant.channel, channel);
    await replacing;
    assert.equal((await live(role, { binding })).status, 403);
    assert.equal((await (await live(role)).json()).grant.channel, next.grant.channel);
    r.advance(7900);
    await r.observe(role);
    assert.equal((await (await live(role)).json()).leaseMs, 100);
    r.advance(101);
    assert.equal((await (await live(role)).json()).grant, undefined);
    r.advance(7900);
    assert.equal((await live(role)).status, 409);
    await r.observe(peer);
    assert.equal((await (await live(peer)).json()).grant, undefined);
    await r.observe(role);
    const fresh = await (await live(peer)).json();
    assert.notEqual(fresh.grant.channel, next.grant.channel);
    assert.equal(r.rtcMedia.publications.length, 0);
  });
}
