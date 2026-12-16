import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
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
  t.after(async () => { await rooms.close(); await rm(dir, { recursive: true, force: true }); });
  const id = rooms.submit(source, randomUUID()).room.id;
  async function finished() {
    for (let count = 0; count < 500; count++) {
      const room = rooms.getPaired(id);
      if (['ready', 'failed'].includes(room.status)) return room;
      await delay(10);
    }
    assert.fail('Download did not finish');
  }
  return { rooms, id, dir, paths, finished };
}

// Each pull represents ten seconds passing before the CDN delivers another chunk.
function paced(media, signal, tick) {
  let offset = 0;
  return new Response(new ReadableStream({
    async pull(controller) {
      await setImmediate();
      tick(10_000);
      signal.throwIfAborted();
      const end = Math.min(media.length, offset + Math.ceil(media.length / 20));
      controller.enqueue(media.subarray(offset, end));
      offset = end;
      if (offset === media.length) controller.close();
    },
  }, { highWaterMark: 0 }), { headers: { 'Content-Length': String(media.length) } });
}

test('progressing video and audio each cross 180 seconds and make the Room ready', async t => {
  const chunks = [];
  const { finished, paths } = await roomFixture(t, (path, media, signal) =>
    paced(media, signal, ms => { t.mock.timers.tick(ms); if (!signal.aborted) chunks.push(path); }));
  const room = await finished();
  assert.equal(room.status, 'ready', JSON.stringify({ error: room.error?.code, received: chunks.length }));
  assert.equal(chunks.length, 40);
  assert.deepEqual(paths, ['/video', '/audio']);
});
