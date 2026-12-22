import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { openRooms } from '../src/rooms.js';
import { createMacPublisher } from '../src/mac/bridge.js';
import { connection } from '../src/mac/wire.js';

const part = { bvid: 'BV1TDyazeEuY', part: 1 };
const day = 86400000;
async function waitFor(read) {
  for (let i = 0; i < 300; i++) {
    const result = read();
    if (result) return result;
    await delay(10);
  }
  assert.fail('Room did not reach expected state');
}

async function setup(t, importer) {
  const root = await mkdtemp(join(tmpdir(), 'mac-direct-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = Date.now();
  const gateway = createMacPublisher({ agora: { clockNow: Date.now }, key: 'x'.repeat(48) });
  const rooms = openRooms(join(root, 'vps'), gateway.importer, { now: () => now });
  t.after(() => rooms.close());
  const { openFilms } = await import('../src/mac/films.js');
  const films = await openFilms(join(root, 'mac'), importer);
  function connect() {
    const session = films.session((...args) => peer.call(...args));
    const link = gateway.connect((msg) => queueMicrotask(() => peer.receive(structuredClone(msg))));
    const peer = connection((msg) => queueMicrotask(() => link.receive(structuredClone(msg))), session.handle);
    function disconnect() {
      link.close();
      peer.close();
      session.close();
    }
    t.after(disconnect);
    return { disconnect, sweep: () => films.sweep((id) => peer.call(id, 'discard')) };
  }
  const create = () => rooms.submit(part, randomUUID()).room.id;
  const ready = (id) => waitFor(() => rooms.getPaired(id).status === 'ready' && rooms.macSource(id, 1));
  return { rooms, root, create, ready, connect, films, advance: (ms) => (now += ms) };
}

test('Offline imports wait for the Mac, relay its download meter and never write VPS media', async (t) => {
  const finish = Promise.withResolvers();
  const f = await setup(t, async ({ source, output, update }) => {
    assert.deepEqual(source, part);
    update({ title: 'test film' });
    update({ status: 'downloading', readDownload: () => ({ kind: 'video', receivedBytes: 3, bytesPerSecond: 2 }) });
    await finish.promise;
    await writeFile(output, 'abc');
    return 10;
  });
  const id = f.create();
  assert.equal(f.rooms.getPaired(id).macOffline, true);
  f.connect();
  assert.equal((await waitFor(() => f.rooms.getPaired(id).download)).bytesPerSecond, 2);
  finish.resolve();
  const source = await f.ready(id);
  assert.equal(f.rooms.getPaired(id).title, 'test film');
  await assert.rejects(readdir(join(f.root, 'vps/paired')), { code: 'ENOENT' });
  const file = await f.films.stage({ ...source, signal: new AbortController().signal });
  assert.equal(await readFile(file.path, 'utf8'), 'abc');
  await file.close();
  await writeFile(file.path, 'bad');
  await assert.rejects(f.films.stage({ ...source, signal: new AbortController().signal }));
});

test('Watched parts last seven days after the latest end, with pins protecting live readers', async (t) => {
  let calls = 0;
  const f = await setup(t, async ({ output }) => {
    await writeFile(output, 'movie' + ++calls);
    return 10;
  });
  const link = f.connect();
  const id = f.create();
  const original = await f.ready(id);
  f.advance(day / 2);
  f.rooms.savePairedTerminal(id, 'finished');
  f.advance(6 * day);
  const second = f.create();
  const replay = await f.ready(second);
  assert.equal(calls, 1);
  assert.deepEqual(replay.reference, original.reference);
  f.rooms.savePairedTerminal(second, 'ended');
  f.advance(7 * day - 1);
  await link.sweep();
  const held = await f.films.stage({ ...original, signal: new AbortController().signal });
  f.advance(1);
  await link.sweep();
  assert.equal(await readFile(held.path, 'utf8'), 'movie1');
  held.close();
  await link.sweep();
  await assert.rejects(readFile(held.path), { code: 'ENOENT' });
  await f.ready(f.create());
  assert.equal(calls, 2);
});

test('Unwatched copies expire from verification, except while a newer Room can start', async (t) => {
  let calls = 0;
  const f = await setup(t, async ({ output }) => {
    await writeFile(output, 'movie' + ++calls);
    return 10;
  });
  const link = f.connect();
  const original = await f.ready(f.create());
  f.advance(7 * day - 1);
  const second = f.create();
  await f.ready(second);
  f.advance(1);
  await link.sweep();
  assert.deepEqual(f.rooms.macSource(second, 1).reference, original.reference);
  f.advance(day);
  await link.sweep();
  assert.deepEqual(await readdir(join(f.root, 'mac')), ['work']);
  await f.ready(f.create());
  assert.equal(calls, 2);
});

test('A replacement session restarts the import and ignores the old download', async (t) => {
  let calls = 0;
  const f = await setup(t, async ({ output, signal }) => {
    if (++calls === 1) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    signal.throwIfAborted();
    await writeFile(output, 'new');
    return 10;
  });
  const old = f.connect();
  const id = f.create();
  await waitFor(() => calls === 1);
  old.disconnect();
  await waitFor(() => f.rooms.getPaired(id).macOffline);
  f.connect();
  await f.ready(id);
  assert.equal(calls, 2);
  assert.deepEqual(await readdir(join(f.root, 'mac/work')), []);
});

test('A decoder repair stays on the Mac and is private to the Interrupted Room', async (t) => {
  const f = await setup(
    t,
    Object.assign(
      async ({ output }) => {
        await writeFile(output, 'original');
        return 12;
      },
      {
        diagnoseInterruption: async (path) =>
          (await readFile(path, 'utf8')) === 'original' ? 'audio' : 'original',
        async repairPlayback(path, output, duration, signal, update, plan) {
          assert.equal(plan, 'audio');
          await writeFile(output, 'repaired');
          return duration;
        },
      },
    ),
  );
  const active = f.connect();
  const id = f.create();
  const original = await f.ready(id);
  f.rooms.interruptPlayback(id, original.reference, 2, Date.now(), true);
  await waitFor(() => f.rooms.getPaired(id).recoveryPlan === 'audio');
  active.disconnect();
  assert.equal(f.rooms.startRepair(id), true);
  assert.equal(f.rooms.getPaired(id).macOffline, true);
  f.connect();
  await waitFor(() => f.rooms.getPaired(id).repair === 'complete');
  assert.notDeepEqual((await f.ready(id)).reference, original.reference);
  assert.deepEqual((await f.ready(f.create())).reference, original.reference);
});

test('Missing original files can be fetched by BV and part only when their bytes still match', async (t) => {
  let body = 'movie';
  const f = await setup(t, async ({ output, update }) => {
    update({ status: 'downloading', readDownload: () => ({ kind: 'movie', receivedBytes: 3, bytesPerSecond: 2 }) });
    update({ status: 'preparing', processingPercent: 70 });
    await writeFile(output, body);
    return 10;
  });
  f.connect();
  const entry = await f.ready(f.create());
  const path = join(f.root, 'mac', entry.reference.sourceId + '.mp4');
  await rm(path);
  const events = [];
  const input = { ...entry, signal: new AbortController().signal, progress: data => events.push(data) };
  const held = await f.films.stage(input);
  assert.ok(events.some(event => event.download?.bytesPerSecond === 2));
  assert.ok(events.some(event => event.processingPercent === 70));
  held.close();
  await rm(path);
  body = 'other';
  await assert.rejects(f.films.stage(input));
  assert.deepEqual(await readdir(join(f.root, 'mac')), ['work']);
});

test('The prepared reader is bound to the same file verified by staging', async (t) => {
  const { openOpeningSource } = await import('../src/opening-native.js');
  const f = await setup(t, async ({ output }) => {
    await writeFile(output, 'movie');
    return 10;
  });
  f.connect();
  const file = await f.films.stage({ ...(await f.ready(f.create())), signal: new AbortController().signal });
  const approved = openOpeningSource(file.path, file.identity);
  approved.close();
  await writeFile(file.path, 'other');
  assert.throws(() => openOpeningSource(file.path, file.identity));
  file.close();
});

test('A failed Mac download cannot issue a source descriptor, and retry keeps the attempt fenced', async (t) => {
  const { ImportError } = await import('../src/importer.js');
  let calls = 0;
  const f = await setup(t, async ({ output }) => {
    if (!calls++) throw new ImportError('network');
    await writeFile(output, 'movie');
    return 10;
  });
  f.connect();
  const id = f.create();
  await waitFor(() => f.rooms.getPaired(id).status === 'failed');
  assert.equal(f.rooms.getPaired(id).error.code, 'network');
  assert.equal(f.rooms.macSource(id, 1), undefined);
  f.rooms.retryPaired(id, 1);
  await waitFor(() => f.rooms.macSource(id, 2));
  assert.equal(f.rooms.macSource(id, 1), undefined);
});
