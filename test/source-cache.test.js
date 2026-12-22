import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ReadStream } from 'node:fs';
import { mkdtemp, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createRoomOpening } from '../src/room-opening.js';
import { ImportError } from '../src/importer.js';
import { openRooms } from '../src/rooms.js';

const monday = Date.parse('2026-12-14T20:00:00Z');
const day = 86_400_000;
const week = 7 * day;
const video = { bvid: 'BV1TDyazeEuY', part: 1 };
async function fixture(t, { localOnly = false, prepareCached, repairTiming, diagnoseInterruption, verifyTail = () => false, supportsAudioTail = false, media = part => 'prepared part ' + part } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'private-sources-'));
  const objects = new Map();
  const gets = [];
  const store = {
    identity: 'offline/test-bucket',
    async put(key, path) { objects.set(key, await readFile(path)); },
    async get(key) {
      gets.push(key);
      if (!objects.has(key)) throw Object.assign(new Error('Missing'), { name: 'NoSuchKey' });
      return Readable.from([objects.get(key)]);
    },
    async remove(key) { objects.delete(key); },
  };
  let time = monday, imports = 0, rooms;
  function start() {
    const importVideo = async ({ source, output, update, onVerifiedAudioTail }) => {
      imports++;
      update({ title: 'Part ' + source.part, coverUrl: 'https://i0.hdslb.com/bfs/archive/' + source.part + '.jpg' });
      await writeFile(output, await media(source.part));
      if (verifyTail(imports)) onVerifiedAudioTail();
      return 30;
    };
    importVideo.repairTiming = repairTiming;
    importVideo.diagnoseInterruption = diagnoseInterruption;
    importVideo.canRepairTiming = async () => true;
    importVideo.prepareCached = prepareCached;
    importVideo.supportsAudioTail = supportsAudioTail;
    rooms = openRooms(root, importVideo, { now: () => time, privateStore: localOnly ? undefined : store });
  }
  start();
  t.after(async () => { await rooms.close(); await rm(root, { recursive: true, force: true }); });
  async function ready(id) {
    for (let i = 0; i < 200; i++) {
      if (rooms.getPaired(id).status === 'ready') return (await rooms.pairedSource(id, 1)).path;
      await delay(5);
    }
    assert.fail('Room did not become ready');
  }
  return {
    get rooms() { return rooms; }, get imports() { return imports; }, objects, gets, root, store,
    submit: (source = video) => rooms.submit(source, randomUUID()).room.id, ready,
    setTime(value) { time = value; },
    async restart(whileStopped, options = {}) {
      await rooms.close();
      localOnly = options.localOnly ?? localOnly;
      supportsAudioTail = options.supportsAudioTail ?? supportsAudioTail;
      whileStopped?.();
      start();
    },
  };
}

function holdPartTwo() {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  return {
    entered: entered.promise, release: release.resolve,
    async media(part) {
      if (part === 2) {
        entered.resolve();
        await release.promise;
      }
      return 'prepared part ' + part;
    },
  };
}

test('a local cached conversion reports processing until the worker validates its output', async t => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const f = await fixture(t, { localOnly: true, async prepareCached(path, output, duration) {
    entered.resolve();
    await finish.promise;
    await writeFile(output, await readFile(path));
    return { duration };
  } });
  await f.ready(f.submit());
  await f.restart(() => {
    const db = new DatabaseSync(join(f.root, 'rooms.sqlite'));
    db.exec('UPDATE private_sources SET prepared=0');
    db.close();
  });
  const id = f.submit();
  await entered.promise;
  try { assert.equal(f.rooms.getPaired(id).status, 'preparing'); }
  finally { finish.resolve(); }
  await f.ready(id);
  assert.equal(f.imports, 1);
});

test('prepared P1 Rooms become ready while an unrelated P2 import is blocked', async t => {
  const p2Import = holdPartTwo();
  const f = await fixture(t, { localOnly: true, media: p2Import.media });
  const first = f.submit();
  const path = await f.ready(first);
  await f.restart();
  const p2 = f.submit({ ...video, part: 2 });
  await p2Import.entered;
  try {
    const a = f.submit(), b = f.submit();
    assert.deepEqual(await Promise.all([f.ready(a), f.ready(b)]), [path, path]);
    assert.equal(f.rooms.getPaired(a).coverUrl, 'https://i0.hdslb.com/bfs/archive/1.jpg');
    assert.equal(f.rooms.getPaired(p2).status, 'downloading');
    assert.equal(f.imports, 2);
    f.rooms.savePairedTerminal(a, 'ended');
    assert.equal(f.rooms.getPaired(b).playbackTerminal, undefined);
    assert.equal((await f.rooms.pairedSource(b, 1)).path, path);
  } finally { p2Import.release(); }
  assert.notEqual(await f.ready(p2), path);
  assert.equal(f.rooms.getPaired(p2).title, 'Part 2');
  assert.equal(f.rooms.getPaired(p2).coverUrl, 'https://i0.hdslb.com/bfs/archive/2.jpg');
  assert.equal(f.imports, 2);
});

for (const condition of ['missing', 'damaged', 'remote-only', 'legacy', 'expired']) {
  test(`P1 (${condition}) waits for the import worker while prepared P3 is reused`, async t => {
    const p2Import = holdPartTwo();
    let conversions = 0;
    const f = await fixture(t, {
      localOnly: condition !== 'remote-only', media: p2Import.media,
      prepareCached() { conversions++; return { reuse: true }; },
    });
    const original = await f.ready(f.submit());
    f.setTime(monday + day / 2);
    const part3 = { ...video, part: 3 };
    const sentinel = await f.ready(f.submit(part3));
    await f.rooms.cleanSources();
    if (condition === 'legacy') {
      await f.restart(() => {
        const db = new DatabaseSync(join(f.root, 'rooms.sqlite'));
        try { db.exec('UPDATE private_sources SET prepared = 0 WHERE part = 1'); }
        finally { db.close(); }
      });
    } else if (condition === 'damaged') {
      await writeFile(original, 'damaged! part 1');
    } else if (condition !== 'expired') {
      await rm(original);
    }

    const p2 = f.submit({ ...video, part: 2 });
    await p2Import.entered;
    if (condition === 'expired') f.setTime(monday + day);
    const remoteReads = f.gets.length;
    const a = f.submit(), b = f.submit();
    try {
      assert.equal(await f.ready(f.submit(part3)), sentinel);
      assert.equal(f.rooms.getPaired(p2).status, 'downloading');
      for (const id of [a, b]) assert.equal(f.rooms.getPaired(id).status, 'queued');
      assert.equal(f.imports, 3);
      assert.equal(f.gets.length, remoteReads);
      assert.equal(conversions, 0);
    } finally { p2Import.release(); }

    const restored = await f.ready(a);
    assert.equal(await f.ready(b), restored);
    assert.equal(await readFile(restored, 'utf8'), 'prepared part 1');
    assert.equal(f.imports, ['missing', 'damaged', 'expired'].includes(condition) ? 4 : 3);
    assert.equal(conversions, condition === 'legacy' ? 1 : 0);
    assert.equal(f.rooms.getPaired(p2).title, 'Part 2');
  });
}

async function sharedRooms(t) {
  const bytes = Buffer.alloc(2 * 1024 * 1024, 0x35);
  const f = await fixture(t, { localOnly: true, media: () => bytes });
  const first = f.submit();
  const path = await f.ready(first);
  const second = f.submit();
  assert.notEqual(first, second);
  assert.equal(await f.ready(second), path);
  await f.restart();
  return { f, first, second, path, bytes };
}

// Hold the first filesystem stream before its first read, with the file already open.
function observeReads(t, path) {
  const streams = new Set();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const read = ReadStream.prototype._read;
  t.mock.method(ReadStream.prototype, '_read', function(size) {
    if (this.path === path && !streams.has(this)) {
      streams.add(this);
      if (streams.size === 1) {
        entered.resolve(this);
        void release.promise.then(() => { if (!this.destroyed) read.call(this, size); });
        return;
      }
    }
    read.call(this, size);
  });
  t.after(release.resolve);
  return { entered: entered.promise, resume: release.resolve, sizes: () => [...streams].map(s => s.bytesRead) };
}

test('two Rooms share one complete local verification after restart', async t => {
  const { f, first, second, path, bytes } = await sharedRooms(t);
  const reads = observeReads(t, path);
  const a = f.rooms.pairedSource(first, 1);
  await reads.entered;
  const b = f.rooms.pairedSource(second, 1);
  reads.resume();
  const source = { path, duration: 30 };
  assert.deepEqual(await Promise.all([a, b]), [source, source]);
  assert.deepEqual(reads.sizes(), [bytes.length]);
  assert.deepEqual(await f.rooms.pairedSource(second, 1), source);
  assert.deepEqual(reads.sizes(), [bytes.length]);
});

test('replacing an open file fences both old lookups and verifies the new identity independently', async t => {
  const { f, first, second, path, bytes } = await sharedRooms(t);
  const reads = observeReads(t, path);
  const old = f.rooms.pairedSource(first, 1);
  await reads.entered;
  const joined = f.rooms.pairedSource(second, 1);
  await writeFile(path + '.replacement', bytes);
  await rename(path + '.replacement', path);
  try {
    assert.equal((await f.rooms.pairedSource(second, 1)).path, path);
  } finally { reads.resume(); }
  assert.deepEqual(await Promise.all([old, joined]), [undefined, undefined]);
  assert.equal((await f.rooms.pairedSource(first, 1)).path, path);
  assert.deepEqual(reads.sizes(), [bytes.length, bytes.length]);
});

test('both Rooms reject in-place corruption and retry with repaired bytes', async t => {
  const { f, first, second, path, bytes } = await sharedRooms(t);
  const reads = observeReads(t, path);
  const a = f.rooms.pairedSource(first, 1);
  await reads.entered;
  const b = f.rooms.pairedSource(second, 1);
  await writeFile(path, Buffer.alloc(bytes.length, 0x47));
  reads.resume();
  assert.deepEqual(await Promise.all([a, b]), [undefined, undefined]);
  assert.equal(await f.rooms.pairedSource(first, 1), undefined);
  await writeFile(path, bytes);
  assert.equal((await f.rooms.pairedSource(second, 1)).path, path);
  assert.deepEqual(reads.sizes(), [bytes.length, bytes.length, bytes.length]);
});

test('a transient local read failure allows a retry of the unchanged file', async t => {
  const { f, first, second, path, bytes } = await sharedRooms(t);
  const reads = observeReads(t, path);
  const a = f.rooms.pairedSource(first, 1);
  const stream = await reads.entered;
  const b = f.rooms.pairedSource(second, 1);
  stream.destroy(new Error('Interrupted fixture read'));
  reads.resume();
  assert.deepEqual(await Promise.all([a, b]), [undefined, undefined]);
  assert.equal((await f.rooms.pairedSource(second, 1)).path, path);
  assert.deepEqual(reads.sizes(), [0, bytes.length]);
});

test('different prepared generations of the same BV and part can finish independently', async t => {
  let media = 'original generation';
  const f = await fixture(t, { localOnly: true, media: () => media, supportsAudioTail: true, verifyTail: count => count === 1 });
  const first = f.submit();
  const original = await f.ready(first);
  await rename(original, original + '.saved');
  media = 'another generation';
  const second = f.submit();
  const next = await f.ready(second);
  assert.notEqual(original, next);
  await rename(original + '.saved', original);
  await f.restart();

  const reads = observeReads(t, original);
  const a = f.rooms.pairedSource(first, 1);
  await reads.entered;
  try {
    const b = await f.rooms.pairedSource(second, 1);
    assert.deepEqual(b, { path: next, duration: 30 });
    assert.equal(await readFile(b.path, 'utf8'), 'another generation');
  } finally { reads.resume(); }
  const verified = await a;
  assert.equal(verified.path, original);
  assert.ok(verified.verifiedTailIdentity);
  assert.equal(await readFile(original, 'utf8'), 'original generation');
  await writeFile(original, 'damaged');
  assert.deepEqual(await f.rooms.pairedSource(first, 1), { path: next, duration: 30 });
  await f.restart();
  assert.equal((await f.rooms.pairedSource(first, 1)).path, next);
  assert.equal(f.imports, 2);
});

test('a repair waiting for the import worker stays queued on the same Room', async t => {
  const blocker = holdPartTwo();
  const f = await fixture(t, { localOnly: true, media: blocker.media, async repairTiming(_path, output) {
    await writeFile(output, 'corrected');
    return 30;
  } });
  const id = f.submit();
  const retained = await f.ready(id);
  f.submit({ ...video, part: 2 });
  await blocker.entered;
  try {
    await f.rooms.offerRepair(id, retained);
    assert.equal(f.rooms.startRepair(id), true);
    assert.equal(f.rooms.getPaired(id).status, 'queued');
    assert.equal(f.rooms.getPaired(id).processingPercent, undefined);
  } finally { blocker.release(); }
  await f.ready(id);
});

test('repair changes only the requesting Room attachment while a sibling holds the shared file', async t => {
  const f = await fixture(t, { localOnly: true, async repairTiming(_path, out) {
    await writeFile(out, 'corrected file');
    return 30;
  } });
  const first = f.submit(), other = f.submit();
  const original = await f.ready(other);
  assert.equal(await f.ready(first), original);
  const reader = f.rooms.holdSource(other);
  try {
    await f.rooms.offerRepair(first, original);
    assert.equal(f.rooms.startRepair(first), true);
    const corrected = await f.ready(first);
    assert.notEqual(corrected, original);
    assert.equal(await readFile(corrected, 'utf8'), 'corrected file');
    assert.equal((await f.rooms.pairedSource(other, 1)).path, original);
    assert.equal(await readFile(original, 'utf8'), 'prepared part 1');
    assert.equal(await f.ready(f.submit()), original);
    assert.equal(f.imports, 1);
  } finally { f.rooms.releaseSource(other, reader); }
});

for (const backup of [true, false]) {
  test('a missing correction ' + (backup ? 'restores its exact private backup' : 'never falls back to refused sibling bytes'), async t => {
    const f = await fixture(t, { localOnly: !backup, async repairTiming(_path, output) {
      await writeFile(output, 'corrected file');
      return 30;
    } });
    const id = f.submit(), sibling = f.submit();
    const original = await f.ready(id);
    assert.equal(await f.ready(sibling), original);
    await f.rooms.offerRepair(id, original);
    assert.equal(f.rooms.startRepair(id), true);
    const corrected = await f.ready(id);
    await f.rooms.cleanSources();
    await rm(corrected);
    await f.restart();
    if (backup) {
      const result = await f.rooms.pairedSource(id, 1);
      assert.equal(result.path, corrected);
      assert.equal(await readFile(result.path, 'utf8'), 'corrected file');
    } else {
      await assert.rejects(f.rooms.pairedSource(id, 1), { code: 'repair-unavailable' });
    }
    assert.equal((await f.rooms.pairedSource(sibling, 1)).path, original);
    assert.equal(f.imports, 1);
  });
}

test('a missing attached generation preserves the last available sibling’s verified refusal', async t => {
  const f = await fixture(t, { localOnly: true, prepareCached() { throw new ImportError('codec'); } });
  const first = f.submit();
  const original = await f.ready(first);
  await rm(original);
  const second = f.submit();
  await f.ready(second);
  await f.restart(() => {
    const db = new DatabaseSync(join(f.root, 'rooms.sqlite'));
    db.exec('UPDATE private_sources SET prepared = 0');
    db.close();
  });
  await assert.rejects(f.rooms.pairedSource(first, 1), { code: 'codec', retryable: false });
});

test('withdrawing one Room during verification preserves the other Room’s Resume', async t => {
  const { f, first, second, path, bytes } = await sharedRooms(t);
  f.rooms.saveParkedRoom(second, 16.25, monday);
  const publications = [];
  function enterRoom(id) {
    const prepared = Promise.withResolvers();
    const opening = createRoomOpening(id, {
      room: () => f.rooms.getPaired(id), source: attempt => f.rooms.pairedSource(id, attempt),
      now: () => monday, parkedRoom: f.rooms.parkedRoom(id),
      seatCurrent: (role, binding) => binding === id + role,
      media: { prepare({ roomId, startPosition, source }) {
        publications.push({ roomId, startPosition, path: source.path });
        prepared.resolve();
        return { id: randomUUID(), prepared: Promise.resolve() };
      } },
    });
    const state = role => opening.observe(role, id + role, false);
    const command = (role, action) => assert.ok(opening.command(role, id + role, { action, revision: state(role).revision }));
    return { command, state, prepared: prepared.promise };
  }
  const reads = observeReads(t, path);
  const firstOpening = enterRoom(first);
  const resumingOpening = enterRoom(second);
  firstOpening.command('host', 'confirm');
  firstOpening.command('guest', 'confirm');
  await reads.entered;
  resumingOpening.command('host', 'resume');
  resumingOpening.command('guest', 'confirm');
  firstOpening.command('host', 'cancel');
  reads.resume();
  await resumingOpening.prepared;
  assert.deepEqual(publications, [{ roomId: second, startPosition: 16.25, path }]);
  assert.equal(firstOpening.state('host').failure, 'cancelled');
  const resumed = resumingOpening.state('host').publication;
  assert.ok(resumed);
  firstOpening.command('host', 'confirm');
  firstOpening.command('guest', 'confirm');
  await firstOpening.prepared;
  assert.deepEqual(publications[1], { roomId: first, startPosition: 0, path });
  assert.notEqual(firstOpening.state('host').publication, resumed);
  assert.equal(resumingOpening.state('host').publication, resumed);
  assert.deepEqual(reads.sizes(), [bytes.length]);
});

test('shutdown cancels the shared local read and a reopened Room retries', async t => {
  const { f, first, second, path, bytes } = await sharedRooms(t);
  const reads = observeReads(t, path);
  const a = f.rooms.pairedSource(first, 1);
  await reads.entered;
  const b = f.rooms.pairedSource(second, 1);
  const restart = f.restart();
  try {
    assert.equal(await Promise.race([restart.then(() => true), delay(1000, false, { ref: false })]), true);
  } finally {
    reads.resume();
    await restart;
  }
  assert.deepEqual(await Promise.all([a, b]), [undefined, undefined]);
  assert.equal((await f.rooms.pairedSource(second, 1)).path, path);
  assert.deepEqual(reads.sizes(), [0, bytes.length]);
});

test('local cleanup leaves an in-flight Room source read intact through expiry', async t => {
  const { f, first, path, bytes } = await sharedRooms(t);
  const reads = observeReads(t, path);
  const opening = f.rooms.pairedSource(first, 1);
  await reads.entered;
  f.setTime(monday + day);
  try {
    await f.rooms.cleanSources();
    assert.deepEqual(await readFile(path), bytes);
  } finally { reads.resume(); }
  assert.equal(await opening, undefined);
  await f.rooms.cleanSources();
  await assert.rejects(readFile(path), { code: 'ENOENT' });
});

test('switching to local-only reclaims eligible bytes and keeps the private deletion journal', async t => {
  const f = await fixture(t);
  const id = f.submit();
  const path = await f.ready(id);
  await f.rooms.cleanSources();
  assert.equal(f.objects.size, 1);
  f.rooms.savePairedTerminal(id, 'ended');
  f.setTime(monday + day);
  await f.restart(undefined, { localOnly: true });
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.equal(f.objects.size, 1);
  await f.restart(undefined, { localOnly: false });
  await f.rooms.cleanSources();
  assert.equal(f.objects.size, 1);
  f.setTime(monday + week);
  await f.rooms.cleanSources();
  assert.equal(f.objects.size, 0);
});

test('periodic local cleanup uses the latest viewing end and preserves completed Room URLs', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t, { localOnly: true });
  const first = f.submit();
  const path = await f.ready(first);
  const second = f.submit();
  assert.equal(await f.ready(second), path);
  f.rooms.savePairedTerminal(first, 'ended');
  f.setTime(monday + day / 2);
  f.rooms.savePairedTerminal(second, 'finished');
  f.setTime(monday + day * 1.5 - 1);
  await f.restart();
  assert.equal(await readFile(path, 'utf8'), 'prepared part 1');
  f.setTime(monday + day * 1.5);
  t.mock.timers.tick(60_000);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  await f.rooms.cleanSources();
  await f.restart();
  assert.equal(f.rooms.getPaired(first).playbackTerminal, 'ended');
  assert.equal(f.rooms.getPaired(second).playbackTerminal, 'finished');
});

test('a pending local acquisition protects the last reusable source during cleanup', async t => {
  const { f, first, second, path } = await sharedRooms(t);
  f.rooms.savePairedTerminal(first, 'ended');
  f.rooms.savePairedTerminal(second, 'finished');
  f.setTime(monday + day - 1);
  const reads = observeReads(t, path);
  const next = f.submit();
  await reads.entered;
  f.setTime(monday + day);
  try {
    await f.rooms.cleanSources();
    assert.ok((await readFile(path)).length);
  } finally { reads.resume(); }
  assert.equal(await f.ready(next), path);
  assert.equal(f.imports, 1);
});

test('upgrade retains the original Parked deadline, unconfirmed closures and held publishers', async t => {
  const f = await fixture(t, { localOnly: true });
  const parked = f.submit(), uncertain = f.submit(), held = f.submit(), finished = f.submit();
  const path = await f.ready(parked);
  for (const id of [uncertain, held, finished]) assert.equal(await f.ready(id), path);
  f.rooms.saveParkedRoom(parked, 16.25, monday);
  f.rooms.savePairedTerminal(uncertain, 'ending');
  f.rooms.savePairedTerminal(finished, 'finished');
  const token = f.rooms.holdSource(held);
  const queued = randomUUID();
  f.setTime(monday + day - 1);
  await f.restart(() => {
    const db = new DatabaseSync(join(f.root, 'rooms.sqlite'));
    try {
      db.exec('ALTER TABLE paired_rooms DROP COLUMN firstPlaybackUntil');
      db.prepare("INSERT INTO paired_rooms (id,bvid,part,status) VALUES (?,?,?, 'queued')")
        .run(queued, video.bvid, 2);
    } finally { db.close(); }
  });
  assert.deepEqual({ ...f.rooms.parkedRoom(parked) }, { position: 16.25, stoppedAt: monday });
  assert.equal((await f.rooms.pairedSource(parked, 1)).path, path);
  assert.equal(f.rooms.getPaired(uncertain).playbackTerminal, 'end-unconfirmed');
  assert.equal(f.rooms.getPaired(finished).playbackTerminal, 'finished');
  assert.equal(f.rooms.getPaired(held).status, 'ready');
  await f.ready(queued);
  f.setTime(monday + day);
  await f.rooms.cleanSources();
  assert.equal(await readFile(path, 'utf8'), 'prepared part 1');
  f.rooms.savePairedTerminal(held, 'finished');
  f.rooms.savePairedTerminal(uncertain, 'ended');
  f.setTime(monday + 2 * day);
  await f.restart();
  assert.equal(f.rooms.getPaired(queued).status, 'expired');
  assert.equal(await readFile(path, 'utf8'), 'prepared part 1');
  const stillHeld = f.rooms.cleanSources();
  f.rooms.releaseSource(held, token);
  await Promise.all([stillHeld, f.rooms.cleanSources()]);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
});

test('local cleanup reclaims never-played bytes as soon as the last waiting Room expires', async t => {
  const f = await fixture(t, { localOnly: true });
  const first = f.submit();
  const path = await f.ready(first);
  const unrelated = join(f.root, 'paired', 'media', randomUUID() + '.mp4');
  await writeFile(unrelated, 'untracked');
  const unowned = join(f.root, 'paired', 'media', 'manual.mp4');
  await writeFile(unowned, 'manual');
  f.setTime(monday + day / 2);
  const second = f.submit();
  assert.equal(await f.ready(second), path);
  f.setTime(monday + day);
  await f.rooms.cleanSources();
  assert.equal(f.rooms.getPaired(first).status, 'expired');
  assert.equal(f.rooms.getPaired(second).status, 'ready');
  assert.equal(await readFile(path, 'utf8'), 'prepared part 1');
  f.setTime(monday + day * 1.5);
  await f.restart(() => {
    const db = new DatabaseSync(join(f.root, 'rooms.sqlite'));
    try {
      db.prepare('INSERT INTO private_sources (id,bvid,part,duration,latestEnd) VALUES (?,?,?,?,?)')
        .run('manual', video.bvid, 1, 30, monday);
    } finally { db.close(); }
  });
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  await f.rooms.cleanSources();
  assert.equal(f.rooms.getPaired(second).status, 'expired');
  assert.equal(await readFile(unrelated, 'utf8'), 'untracked');
  assert.equal(await readFile(unowned, 'utf8'), 'manual');
  const successor = f.submit();
  assert.notEqual(await f.ready(successor), path);
  assert.equal(f.imports, 2);
});

test('verified private backup restores a new Room and expires seven days from the latest viewing end', async t => {
  const f = await fixture(t);
  const first = f.submit();
  const path = await f.ready(first);
  await f.rooms.cleanSources();
  const [key] = f.objects.keys();
  assert.equal(f.objects.get(key)?.toString(), 'prepared part 1');
  f.objects.set('historical/unrelated.mp4', Buffer.from('untouched'));
  const gets = f.gets.length;
  const second = f.submit();
  assert.equal(await f.ready(second), path);
  assert.equal(f.gets.length, gets);
  f.rooms.savePairedTerminal(first, 'ended');
  await f.rooms.cleanSources();
  assert.equal(await readFile(path, 'utf8'), 'prepared part 1');
  const tuesday = monday + 12.5 * 3_600_000;
  f.setTime(tuesday);
  f.rooms.savePairedTerminal(second, 'finished');
  await f.rooms.cleanSources();
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.ok(f.objects.has(key));
  const proceed = Promise.withResolvers();
  const get = f.store.get;
  f.store.get = async () => Readable.from((async function* () {
    yield f.objects.get(key).subarray(0, 4);
    await proceed.promise;
    yield f.objects.get(key).subarray(4);
  })());
  const third = f.submit();
  try {
    await t.waitFor(() => assert.equal(f.rooms.getPaired(third).download?.receivedBytes, 4), { timeout: 1000 });
    assert.equal(f.rooms.getPaired(third).download.totalBytes, 15);
  } finally {
    proceed.resolve();
    f.store.get = get;
  }
  assert.equal(await readFile(await f.ready(third), 'utf8'), 'prepared part 1');
  assert.equal(f.imports, 1);
  assert.ok(f.gets.length > gets);
  f.rooms.savePairedTerminal(third, 'ended');
  await f.restart();
  f.setTime(monday + day);
  await f.rooms.cleanSources();
  assert.ok(f.objects.has(key));
  f.setTime(tuesday + week - 1);
  await f.rooms.cleanSources();
  assert.ok(f.objects.has(key));
  f.setTime(tuesday + week);
  await f.rooms.cleanSources();
  await f.rooms.cleanSources();
  assert.deepEqual([...f.objects.keys()], ['historical/unrelated.mp4']);
  assert.equal(f.rooms.getPaired(second).playbackTerminal, 'finished');
});

test('a truncated, wrong, or unreadable remote copy protects local bytes and misses fall back to import', async t => {
  const f = await fixture(t);
  const id = f.submit();
  const path = await f.ready(id);
  await f.rooms.cleanSources();
  const [[key, original]] = f.objects;
  f.rooms.savePairedTerminal(id, 'ended');
  const get = f.store.get;
  for (const bad of [Buffer.from('partial'), Buffer.alloc(original.length, 1), null]) {
    f.store.get = async () => {
      if (!bad) throw new Error('Unreadable');
      return Readable.from([bad]);
    };
    await f.rooms.cleanSources();
    assert.deepEqual(await readFile(path), original);
  }
  f.store.get = get;
  await f.rooms.cleanSources();
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  f.objects.set(key, Buffer.alloc(original.length, 2));
  const recovered = await f.ready(f.submit());
  assert.deepEqual(await readFile(recovered), original);
  assert.equal(f.imports, 2);
});

test('a parked Room pins its source until the original deadline and a pending reader survives restart', async t => {
  const f = await fixture(t);
  const id = f.submit();
  const path = await f.ready(id);
  const reader = f.rooms.holdSource(id);
  f.rooms.saveParkedRoom(id, 16.25, monday);
  await f.restart();
  f.setTime(monday + day - 1);
  await f.rooms.cleanSources();
  assert.equal(await readFile(path, 'utf8'), 'prepared part 1');
  assert.deepEqual({ ...f.rooms.parkedRoom(id) }, { position: 16.25, stoppedAt: monday });
  f.setTime(monday + day);
  f.rooms.releaseSource(id, randomUUID());
  await f.rooms.cleanSources();
  assert.equal(await readFile(path, 'utf8'), 'prepared part 1');
  assert.equal(f.objects.size, 1);
  f.rooms.releaseSource(id, reader);
  await f.rooms.cleanSources();
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.equal(f.objects.size, 1);
  f.setTime(monday + week);
  await f.rooms.cleanSources();
  assert.equal(f.objects.size, 0);
});

test('a Room acquiring during verification keeps the local file and delays remote expiry', async t => {
  const f = await fixture(t);
  const first = f.submit();
  const path = await f.ready(first);
  await f.rooms.cleanSources();
  f.rooms.savePairedTerminal(first, 'ended');
  const get = f.store.get;
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  f.store.get = async key => {
    entered.resolve();
    await resume.promise;
    return get(key);
  };
  f.setTime(monday + week - 1);
  const sweeping = f.rooms.cleanSources();
  await entered.promise;
  const next = f.submit();
  assert.equal(await f.ready(next), path);
  f.setTime(monday + week);
  resume.resolve();
  await sweeping;
  assert.equal(await readFile(path, 'utf8'), 'prepared part 1');
  assert.equal(f.objects.size, 1);
  assert.equal(f.imports, 1);
});

test('a committed remote deletion cannot consume a successor, including after an ambiguous delete and restart', async t => {
  const f = await fixture(t);
  const first = f.submit();
  await f.ready(first);
  await f.rooms.cleanSources();
  const [oldKey] = f.objects.keys();
  f.rooms.savePairedTerminal(first, 'finished');
  f.setTime(monday + week);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  f.store.remove = async key => {
    assert.equal(key, oldKey);
    entered.resolve();
    await resume.promise;
    f.objects.delete(key);
    throw new Error('DELETE reply lost');
  };
  const sweeping = f.rooms.cleanSources();
  await entered.promise;
  const next = f.submit();
  const path = await f.ready(next);
  resume.resolve();
  await sweeping;
  f.store.remove = async key => { assert.equal(key, oldKey); f.objects.delete(key); };
  await f.restart();
  await f.rooms.cleanSources();
  assert.equal(f.imports, 2);
  assert.equal(await readFile((await f.rooms.pairedSource(next, 1)).path, 'utf8'), 'prepared part 1');
  assert.equal((await f.rooms.pairedSource(next, 1)).path, path);
  assert.equal(f.objects.size, 1);
  assert.ok(!f.objects.has(oldKey));
});

test('normal service startup backs up, verifies and reclaims a pre-cache Room using only private S3 settings', async t => {
  const { mkdir } = await import('node:fs/promises');
  const { S3Client } = await import('@aws-sdk/client-s3');
  const { startService } = await import('../src/server.js');
  const root = await mkdtemp(join(tmpdir(), 'legacy-room-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = randomUUID();
  const db = new DatabaseSync(join(root, 'rooms.sqlite'));
  db.exec(`CREATE TABLE paired_rooms (
      id TEXT PRIMARY KEY, bvid TEXT, part INTEGER, title TEXT, partTitle TEXT,
      status TEXT, attempt INTEGER, error TEXT, duration REAL, pairingId TEXT);
    CREATE TABLE paired_room_terminals (roomId TEXT PRIMARY KEY, outcome TEXT)`);
  db.prepare('INSERT INTO paired_rooms VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, video.bvid, 1, 'Legacy Room', null, 'ready', 1, null, 30, null);
  db.prepare('INSERT INTO paired_room_terminals VALUES (?,?)').run(id, 'ended');
  const incomplete = randomUUID();
  db.prepare('INSERT INTO paired_rooms VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(incomplete, video.bvid, 2, 'Incomplete legacy source', null, 'ready', 1, null, 30, null);
  db.close();
  const media = join(root, 'paired', 'media');
  await mkdir(media, { recursive: true });
  const path = join(media, id + '.mp4');
  await writeFile(path, 'legacy bytes');
  await writeFile(join(media, incomplete + '.mp4'), 'truncated');
  // Offline FFprobe boundary: one complete two-packet file, one truncated file.
  const probe = join(root, 'fixture-ffprobe');
  await writeFile(probe, `#!${process.execPath}
const { readFileSync } = require('node:fs');
if (!process.argv.includes('-count_packets')) process.exit(1);
const packets = readFileSync(process.argv.at(-1), 'utf8') === 'legacy bytes' ? '2' : '1';
console.log(JSON.stringify({format:{duration:'30'}, streams:[['video','h264'],['audio','aac']].map(
  ([codec_type,codec_name]) => ({codec_type,codec_name,duration:'30',nb_frames:'2',nb_read_packets:packets}))}));
`, { mode: 0o700 });
  const env = { DATA_DIR: root, PORT: '0', FFPROBE_PATH: probe, PATH: process.env.PATH, MEDIA_ORIGIN: 'https://historical.example',
    R2_BUCKET: 'historical-public', R2_ACCESS_KEY_ID: 'historical', R2_SECRET_ACCESS_KEY: 'historical' };
  const calls = [];
  let bytes;
  t.mock.method(S3Client.prototype, 'send', async function(command) {
    calls.push(command.constructor.name);
    assert.equal(command.input.Bucket, 'offline-private');
    assert.equal(command.input.Key, 'bwp/private-sources/v1/' + video.bvid + '/1/' + id + '.mp4');
    assert.equal((await this.config.credentials()).accessKeyId, 'offline');
    if (command.constructor.name === 'PutObjectCommand') {
      const chunks = [];
      for await (const chunk of command.input.Body) chunks.push(chunk);
      bytes = Buffer.concat(chunks);
      return {};
    }
    assert.equal(command.constructor.name, 'GetObjectCommand');
    return { Body: Readable.from([bytes]) };
  });
  const localOnly = await startService(env);
  await localOnly.close();
  assert.equal(await readFile(path, 'utf8'), 'legacy bytes');
  assert.deepEqual(calls, []);
  const config = { ...env, PRIVATE_SOURCE_S3_ENDPOINT: 'https://s3.invalid',
    PRIVATE_SOURCE_S3_BUCKET: 'offline-private', PRIVATE_SOURCE_S3_ACCESS_KEY_ID: 'offline',
    PRIVATE_SOURCE_S3_SECRET_ACCESS_KEY: 'offline' };
  await assert.rejects(startService({ ...config, PRIVATE_SOURCE_S3_BUCKET: env.R2_BUCKET }), /private source S3/);
  await assert.rejects(startService({ ...env, PRIVATE_SOURCE_S3_BUCKET: 'alone' }), /private source S3/);
  const app = await startService(config);
  try {
    for (let i = 0; i < 2000; i++) {
      if (!(await readFile(path).catch(() => null))) break;
      await delay(5);
    }
    assert.deepEqual(calls, ['PutObjectCommand', 'GetObjectCommand']);
    assert.equal(bytes.toString(), 'legacy bytes');
    await assert.rejects(readFile(path), { code: 'ENOENT' });
  } finally { await app.close(); }
});

for (const verifiedAudioTail of [false, true]) test('the original Parked Room restores its ' +
  (verifiedAudioTail ? 'verified audio tail' : 'ordinary source') + ' with the exact backup bytes', async t => {
  const f = await fixture(t, { supportsAudioTail: true, verifyTail: () => verifiedAudioTail });
  const id = f.submit();
  const path = await f.ready(id);
  f.rooms.saveParkedRoom(id, 16.25, monday);
  await f.rooms.cleanSources();
  await writeFile(path, 'damaged');
  await f.restart();
  const source = await f.rooms.pairedSource(id, 1);
  assert.equal(Boolean(source.verifiedTailIdentity), verifiedAudioTail);
  assert.equal(await readFile(source.path, 'utf8'), 'prepared part 1');
  assert.equal(f.rooms.parkedRoom(id).position, 16.25);
  assert.equal(f.imports, 1);
});

test('rolling back the publisher keeps a verified tail out of ordinary prepared playback', async t => {
  const f = await fixture(t, { localOnly: true, supportsAudioTail: true, verifyTail: () => true,
    prepareCached(_path, _output, _duration, _signal, _source, evidence) {
      assert.equal(evidence.verifiedAudioTail, true);
      throw new ImportError('missing-tracks');
    } });
  const id = f.submit();
  await f.ready(id);
  await f.restart(undefined, { supportsAudioTail: false });
  await assert.rejects(f.rooms.pairedSource(id, 1), { code: 'missing-tracks' });
  await f.restart(undefined, { supportsAudioTail: true });
  assert.ok((await f.rooms.pairedSource(id, 1)).verifiedTailIdentity);
});

test('a missing verified backup is replenished from retained bytes on a later cleanup pass', async t => {
  const f = await fixture(t);
  const id = f.submit();
  const path = await f.ready(id);
  await f.rooms.cleanSources();
  const [key] = f.objects.keys();
  f.rooms.savePairedTerminal(id, 'ended');
  f.objects.delete(key);
  await f.rooms.cleanSources();
  assert.equal(await readFile(path, 'utf8'), 'prepared part 1');
  await f.rooms.cleanSources();
  assert.equal(f.objects.get(key)?.toString(), 'prepared part 1');
  await assert.rejects(readFile(path), { code: 'ENOENT' });
});

test('shutdown cancels a stalled private restore before releasing the worker lock', async t => {
  const f = await fixture(t);
  const first = f.submit();
  const path = await f.ready(first);
  f.rooms.savePairedTerminal(first, 'ended');
  await f.rooms.cleanSources();
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  const entered = Promise.withResolvers(), stalled = Promise.withResolvers();
  f.store.get = async (key, signal) => {
    signal.addEventListener('abort', () => stalled.reject(signal.reason), { once: true });
    entered.resolve();
    return stalled.promise;
  };
  const next = f.submit();
  await entered.promise;
  const restarted = f.restart();
  try {
    assert.equal(await Promise.race([restarted.then(() => true), delay(500, false, { ref: false })]), true);
  } finally {
    stalled.reject(new Error('fixture ended'));
    await restarted;
  }
  assert.equal(f.rooms.getPaired(next).error.code, 'interrupted');
});

test('the latest end for a BV and part also protects an earlier backup after a fallback import', async t => {
  const f = await fixture(t);
  const first = f.submit();
  await f.ready(first);
  f.rooms.savePairedTerminal(first, 'ended');
  await f.rooms.cleanSources();
  const [oldKey] = f.objects.keys();
  const get = f.store.get;
  f.store.get = async key => key === oldKey ? Readable.from(['incomplete']) : get(key);
  f.setTime(monday + week - day / 2);
  const next = f.submit();
  await f.ready(next);
  f.store.get = get;
  assert.equal(f.imports, 2);
  f.setTime(monday + week);
  await f.rooms.cleanSources();
  assert.ok(f.objects.has(oldKey), 'another active Room still needs the same BV and part');
  f.rooms.savePairedTerminal(next, 'ended');
  f.setTime(monday + 2 * week - 1);
  await f.rooms.cleanSources();
  assert.equal(f.objects.size, 2);
  f.setTime(monday + 2 * week);
  await f.rooms.cleanSources();
  assert.equal(f.objects.size, 0);
});

test('a fresh Room restores a six-day-old backup and extends only that part from its latest end', async t => {
  const f = await fixture(t);
  const first = f.submit(), other = f.submit({ ...video, part: 2 });
  await f.ready(first);
  await f.ready(other);
  await f.rooms.cleanSources();
  for (const id of [first, other]) f.rooms.savePairedTerminal(id, 'ended');
  await f.rooms.cleanSources();
  f.setTime(monday + 6 * day);
  await f.restart();
  const next = f.submit();
  assert.equal(await readFile(await f.ready(next), 'utf8'), 'prepared part 1');
  assert.equal(f.imports, 2);
  f.rooms.savePairedTerminal(next, 'finished');
  f.setTime(monday + week);
  await f.rooms.cleanSources();
  assert.equal(f.objects.size, 1);
  assert.equal([...f.objects.values()][0].toString(), 'prepared part 1');
  f.setTime(monday + 6 * day + week);
  await f.rooms.cleanSources();
  assert.equal(f.objects.size, 0);
});

test('restart keeps the original verification deadline after a repair detaches the last Room', async t => {
  const f = await fixture(t, { async repairTiming(_path, output) {
    await writeFile(output, 'corrected file');
    return 30;
  } });
  const id = f.submit();
  const path = await f.ready(id);
  await f.rooms.cleanSources();
  const [original] = f.objects.keys();
  f.setTime(monday + day / 2);
  await f.rooms.offerRepair(id, path);
  assert.equal(f.rooms.startRepair(id), true);
  assert.notEqual(await f.ready(id), path);
  await f.rooms.cleanSources();
  assert.equal(f.objects.size, 2);
  await f.restart();
  f.setTime(monday + week);
  await f.rooms.cleanSources();
  assert.equal(f.objects.has(original), false);
  assert.equal(f.objects.size, 1);
});

async function assertExpiresAcrossRestart(f, deadline) {
  f.setTime(deadline - 1);
  await f.restart();
  await f.rooms.cleanSources();
  assert.equal(f.objects.size, 1);
  f.setTime(deadline);
  await f.rooms.cleanSources();
  assert.equal(f.objects.size, 0);
}

test('never-played backups outlive waiting Rooms and expire one week from first verification', async t => {
  const f = await fixture(t);
  const id = f.submit();
  const path = await f.ready(id);
  await f.rooms.cleanSources();
  f.setTime(monday + day);
  await f.rooms.cleanSources();
  assert.equal(f.rooms.getPaired(id).status, 'expired');
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.equal(f.objects.size, 1);
  await assertExpiresAcrossRestart(f, monday + week);
});

test('an unplayed S3 backup from before the upgrade receives one deadline across restarts', async t => {
  const f = await fixture(t);
  await f.ready(f.submit());
  await f.rooms.cleanSources();
  f.setTime(monday + day);
  await f.restart(() => {
    const db = new DatabaseSync(join(f.root, 'rooms.sqlite'));
    try { db.exec('ALTER TABLE private_sources DROP COLUMN firstVerifiedAt'); }
    finally { db.close(); }
  });
  await f.rooms.cleanSources();
  assert.equal(f.objects.size, 1);
  await assertExpiresAcrossRestart(f, monday + day + week);
});

test('a held reader protects a backup past seven days without renewing retention', async t => {
  const f = await fixture(t);
  const id = f.submit();
  const path = await f.ready(id);
  await f.rooms.cleanSources();
  const reader = f.rooms.holdSource(id);
  f.rooms.savePairedTerminal(id, 'ended');
  f.setTime(monday + week);
  await f.rooms.cleanSources();
  assert.equal(f.objects.size, 1);
  assert.equal(await readFile(path, 'utf8'), 'prepared part 1');
  f.rooms.releaseSource(id, reader);
  await f.rooms.cleanSources();
  assert.equal(f.objects.size, 0);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
});

test('Mac staging references only the verified private generation even without a local copy', async t => {
  const f = await fixture(t);
  const id = f.submit();
  const path = await f.ready(id);
  await f.rooms.cleanSources();
  await rm(path);
  const entry = f.rooms.macSource(id, 1);
  assert.equal(entry.key, [...f.objects.keys()][0]);
  assert.equal(entry.size, f.objects.get(entry.key).length);
  assert.match(entry.digest, /^[a-f0-9]{64}$/);
  assert.equal(f.rooms.macSource(id, 2), undefined);
  assert.equal(entry.path, undefined);
});

test('Decoder diagnosis restores only the verified generation staged on the Mac', async t => {
  const checked = Promise.withResolvers();
  const f = await fixture(t, { async diagnoseInterruption(path) {
    checked.resolve(await readFile(path, 'utf8'));
    return 'original';
  } });
  const id = f.submit();
  const path = await f.ready(id);
  await f.rooms.cleanSources();
  await rm(path);
  const source = f.rooms.macSource(id, 1);
  f.rooms.interruptPlayback(id, source.reference, 10, monday, true);
  for (let i = 0; i < 100 && f.rooms.getPaired(id).repair === 'checking'; i++) await delay(5);
  assert.equal(f.rooms.getPaired(id).recoveryPlan,'original');
  assert.equal(await checked.promise, 'prepared part 1');
});

test('Mac source reports a failed backup and retries the same generation', async t => {
  const f = await fixture(t);
  const put = f.store.put;
  f.store.put = async () => { throw new Error('offline'); };
  const id = f.submit();
  await f.ready(id);
  await f.rooms.cleanSources();
  assert.equal(f.rooms.macSource(id,1),undefined);
  f.store.put = put;
  assert.deepEqual(f.rooms.macSource(id,1),{pending:true});
  await f.rooms.cleanSources();
  assert.equal(f.rooms.macSource(id,1).key,[...f.objects.keys()][0]);
});
