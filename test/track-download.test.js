import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createImporter } from '../src/importer.js';
import { openRooms } from '../src/rooms.js';

const source = { bvid: 'BV1TDyazeEuY', part: 1 };
const base = 'https://public.bilivideo.com';

async function roomFixture(t, download, backups = []) {
  const dir = await mkdtemp(join(tmpdir(), 'track-download-'));
  const sample = join(dir, 'sample.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=s=852x480:r=30',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', '1', '-c:v', 'libx264', '-threads:v', '1',
    '-c:a', 'aac', sample]);
  const media = await readFile(sample);
  // Drive both Node's native timeout signals and the importer's timers on one clock.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  const paths = [];
  const importer = createImporter({ fetch(url, { signal }) {
    if (url.pathname.endsWith('/view')) return Response.json({ code: 0, data: {
      title: 'Synthetic', pages: [{ page: 1, cid: 1, duration: 1 }] } });
    if (url.pathname.endsWith('/playurl')) return Response.json({ code: 0, data: { dash: {
      video: [{ codecs: 'avc1.42', baseUrl: base + '/video', backupUrl: backups.map(path => base + path) }],
      audio: [{ codecs: 'mp4a.40.2', baseUrl: base + '/audio' }],
    } } });
    paths.push(url.pathname);
    return download(url.pathname, media, signal);
  } });
  const rooms = openRooms(dir, importer, { now: Date.now });
  let closing;
  const close = () => closing ??= rooms.close();
  t.after(async () => { await close(); await rm(dir, { recursive: true, force: true }); });
  const id = rooms.submit(source, randomUUID()).room.id;
  async function finished() {
    await t.waitFor(() => assert.match(rooms.getPaired(id).status, /^(ready|failed)$/),
      { interval: 10, timeout: 15_000 });
    return rooms.getPaired(id);
  }
  return { rooms, id, dir, paths, finished, close };
}

// Advance the fixture clock before the CDN delivers each of twenty chunks.
function paced(media, signal, beforeChunk) {
  let offset = 0;
  return new Response(new ReadableStream({
    async pull(controller) {
      await setImmediate();
      beforeChunk();
      signal.throwIfAborted();
      const end = Math.min(media.length, offset + Math.ceil(media.length / 20));
      controller.enqueue(media.subarray(offset, end));
      offset = end;
      if (offset === media.length) controller.close();
    },
  }, { highWaterMark: 0 }), { headers: { 'Content-Length': String(media.length) } });
}

test('progressing video and audio each cross 180 seconds and make the Room ready', async t => {
  const chunks = [], readings = [];
  const fixture = await roomFixture(t, (path, media, signal) =>
    paced(media, signal, () => {
      t.mock.timers.tick(10_000);
      if (!signal.aborted) chunks.push(path);
      if (chunks.length === 2 || chunks.length === 22) {
        readings.push([fixture.rooms.getPaired(fixture.id).download, media.length]);
      }
    }));
  const { finished, paths } = fixture;
  const room = await finished();
  assert.equal(room.download, undefined);
  assert.deepEqual(readings.map(([d]) => d?.kind), ['video', 'audio']);
  for (const [download, length] of readings) {
    assert.equal(download.totalBytes, length);
    assert.equal(download.receivedBytes, Math.ceil(length / 20));
  }
  assert.equal(room.status, 'ready', JSON.stringify({ error: room.error?.code, received: chunks.length }));
  assert.equal(chunks.length, 40);
  assert.deepEqual(paths, ['/video', '/audio']);
});

function silentBody(waiting, signal, firstChunk) {
  return new Response(new ReadableStream({
    pull(controller) {
      if (firstChunk) {
        controller.enqueue(firstChunk);
        firstChunk = null;
      } else {
        waiting.resolve(signal);
      }
    },
  }, { highWaterMark: 0 }));
}

async function assertEmptyImport(t, fixture) {
  assert.equal(await fixture.rooms.pairedSource(fixture.id, 1), undefined);
  await t.waitFor(async () => assert.deepEqual(await readdir(join(fixture.dir, 'paired/work')), []));
  assert.deepEqual(await readdir(join(fixture.dir, 'paired/media')), []);
}

for (const stage of ['connection', 'first byte', 'body']) {
  test('silent ' + stage + ' fails the Room and releases the partial download', async t => {
    let elapsed = 0;
    if (stage === 'body') t.mock.method(performance, 'now', () => elapsed);
    const waiting = Promise.withResolvers();
    const fixture = await roomFixture(t, (path, media, signal) => {
      if (stage === 'connection') {
        waiting.resolve(signal);
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      return silentBody(waiting, signal, stage === 'body' ? media.subarray(0, 8) : new Uint8Array());
    });
    const signal = await waiting.promise;
    if (stage === 'body') {
      await t.waitFor(() => assert.equal(fixture.rooms.getPaired(fixture.id).download?.receivedBytes, 8));
      const measurement = () => fixture.rooms.getPaired(fixture.id).download;
      assert.equal(measurement().totalBytes, undefined);
      assert.equal(measurement().bytesPerSecond, undefined);
      elapsed = 1_000;
      assert.equal(measurement().bytesPerSecond, 8);
      elapsed = 6_000;
      assert.equal(measurement().bytesPerSecond, 0);
    }
    t.mock.timers.tick((stage === 'body' ? 60_000 : 30_000) - 1);
    assert.equal(signal.aborted, false);
    assert.equal(fixture.rooms.getPaired(fixture.id).status, 'downloading');
    t.mock.timers.tick(1);
    const room = await fixture.finished();
    assert.equal(room.error?.code, 'network');
    assert.equal(room.error.retryable, true);
    assert.equal(signal.aborted, true);
    await assertEmptyImport(t, fixture);
  });
}

test('a stalled video releases its partial file and a complete backup makes the Room ready', async t => {
  const waiting = Promise.withResolvers();
  let backupStart;
  const fixture = await roomFixture(t, (path, media, signal) => {
    if (path === '/video') return silentBody(waiting, signal, Buffer.from('partial'));
    if (path === '/backup') backupStart = fixture.rooms.getPaired(fixture.id);
    return new Response(media);
  }, ['/backup']);
  const signal = await waiting.promise;
  t.mock.timers.tick(60_000);
  assert.equal((await fixture.finished()).status, 'ready');
  assert.equal(signal.aborted, true);
  assert.deepEqual(fixture.paths, ['/video', '/backup', '/audio']);
  assert.equal(backupStart.status, 'downloading');
  assert.equal(backupStart.download, undefined);
  assert.ok(await fixture.rooms.pairedSource(fixture.id, 1));
  await t.waitFor(async () => assert.deepEqual(await readdir(join(fixture.dir, 'paired/work')), []));
});

test('cancelling a partial track stops the request and skips its backup', async t => {
  const waiting = Promise.withResolvers();
  const fixture = await roomFixture(t, (path, media, signal) => silentBody(waiting, signal, media), ['/backup']);
  const signal = await waiting.promise;
  await fixture.close();
  assert.equal(signal.aborted, true);
  assert.deepEqual(fixture.paths, ['/video']);
  assert.deepEqual(await readdir(join(fixture.dir, 'paired/work')), []);
  assert.deepEqual(await readdir(join(fixture.dir, 'paired/media')), []);
});

test('video and audio share a finite download budget, including backups', async t => {
  const fixture = await roomFixture(t, (path, media, signal) => {
    if (path === '/video') return new Response(null, { status: 503 });
    let chunks = 0;
    return paced(media, signal, () => {
      t.mock.timers.tick(chunks === 0 ? 10_000 : 50_000);
      chunks++;
    });
  }, ['/backup']);
  const room = await fixture.finished();
  assert.equal(room.error?.code, 'network');
  assert.deepEqual(fixture.paths, ['/video', '/backup', '/audio']);
  await assertEmptyImport(t, fixture);
});

test('a short 200 response with a declared length cannot make the Room ready', async t => {
  const fixture = await roomFixture(t, (path, media) => new Response(media, { headers: {
    'Content-Length': String(path === '/video' ? media.length + 1 : media.length),
  } }));
  assert.equal((await fixture.finished()).error?.code, 'network');
  assert.deepEqual(fixture.paths, ['/video']);
  await assertEmptyImport(t, fixture);
});

test('an unannounced oversized chunk cancels the body and leaves no cached source', async t => {
  let cancelled = false;
  const fixture = await roomFixture(t, () => new Response(new ReadableStream({
    start(controller) {
      // A single zero-filled view crosses the limit before any bytes can reach disk.
      controller.enqueue(new Uint8Array(512 * 1024 * 1024 + 1));
    },
    cancel() { cancelled = true; },
  })));
  assert.equal((await fixture.finished()).error?.code, 'limit');
  assert.equal(cancelled, true);
  await assertEmptyImport(t, fixture);
});
