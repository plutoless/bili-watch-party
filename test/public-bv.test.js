import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { chmod, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { openRooms } from '../src/rooms.js';
import { createImporter } from '../src/importer.js';
import { importTailMovie } from './progressive-tail-fixtures.mjs';
import { publicTracks, mediaCases, syntheticImport, largeOpeningMovie } from './public-bv-fixtures.mjs';

test('import metadata selects the requested part cover and drops untrusted artwork', async () => {
  const cover = 'https://i1.hdslb.com/bfs/archive/abcdef123456.jpg';
  for (const [firstFrame, expected] of [[cover, cover], ['https://untrusted.invalid/image.jpg', undefined], [null, undefined]]) {
    let metadata;
    const importer = createImporter({ fetch: async url => {
      assert.ok(url.pathname.endsWith('/view'));
      return Response.json({ code: 0, data: { title: 'Two parts', rights: { pay: 1 }, pages: [
        { page: 1, cid: 10, first_frame: 'https://i0.hdslb.com/bfs/archive/1234.jpg' },
        { page: 2, cid: 20, part: 'Second', first_frame: firstFrame },
      ] } });
    } });
    await assert.rejects(importer({ source: { bvid: 'BV1TDyazeEuY', part: 2 },
      update: event => { metadata = event; }, signal: new AbortController().signal }), { code: 'access' });
    assert.equal(metadata.partTitle, 'Second');
    assert.equal(metadata.coverUrl, expected);
  }
});

for (const row of mediaCases) {
  test('public DASH import prepares ' + row.join(' '), async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bv-format-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await syntheticImport(dir, row);
  });
}

for (const row of [...mediaCases.filter(([name]) => ['hd', 'standard', 'portrait', 'film', 'variable'].includes(name)),
  ['fragmented', '1280x720', '24'], ['film-23976', '852x480', '24000/1001']]) {
  test('qualified publisher retains picture and sound packets for ' + row[0], async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bv-native-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await syntheticImport(dir, row, true, true);
  });
}

test('a large opening keyframe retains native picture and sound packets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-opening-packet-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await syntheticImport(dir, ['oversized-opening', '1280x720', '24'], true, true);
});

test('conversion reports measured media time and waits for validated output', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-progress-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ffmpeg = join(dir, 'encode');
  await writeFile(ffmpeg, '#!/bin/sh\nprintf "out_time_us=0\\nout_time_us=6\\nout_time_us=420000\\nprogress=continue\\nout_time_us=N/A\\nprogress=end\\n"\nexec ffmpeg "$@"\n', { mode: 0o700 });
  const { importer } = publicTracks(dir, ['portrait', '480x852', '30'], 1, false, false, { ffmpeg });
  const events = [];
  await importer({ source: { bvid: 'BV1TDyazeEuY', part: 2 }, workDir: dir, output: join(dir, 'ready.mp4'),
    update(event) { events.push(event); }, signal: new AbortController().signal });
  assert.ok(events.some(event => event.status === 'preparing' && event.processingPercent === 42));
  assert.ok(events.every(event => event.processingPercent !== 0 && event.processingPercent !== 100));
  const measured = events.findIndex(event => event.processingPercent === 42);
  assert.equal(events[measured + 1].processingPercent, undefined);
  const ffprobe = join(dir, 'probe-unknown-clock');
  await writeFile(ffprobe, `#!${process.execPath}
const { execFileSync } = require('node:child_process');
const argv = process.argv.slice(2);
const result = execFileSync('ffprobe', argv, { encoding: 'utf8' });
if (argv.includes('-show_streams')) {
  const data = JSON.parse(result);
  for (const stream of data.streams) delete stream.duration;
  process.stdout.write(JSON.stringify(data));
} else process.stdout.write(result);
`, { mode: 0o700 });
  const unknown = createImporter({ ffmpeg, ffprobe, fetch() { assert.fail('expected a cached conversion'); } });
  const cached = join(dir, 'retained.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-i', join(dir, 'sample.mp4'), '-i', join(dir, 'sound.m4a'), '-c', 'copy', cached]);
  const stages = [];
  const prepared = await unknown.prepareCached(cached, join(dir, 'unknown.mp4'), 1, new AbortController().signal,
    { bvid: 'BV1TDyazeEuY', part: 2 }, { update(event) { stages.push(event); } });
  assert.ok(prepared.duration > 0);
  assert.ok(stages.every(event => event.processingPercent === undefined));
});

test('preparing a delayed audio track keeps the tone at its source position', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-audio-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { importer } = publicTracks(dir, ['native-rounded', '852x480', '30']);
  const audio = join(dir, 'sound.m4a'), delayed = join(dir, 'delayed.m4a'), output = join(dir, 'output.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-i', audio, '-c', 'copy', '-output_ts_offset', '0.25', delayed]);
  await rename(delayed, audio);
  await importer({ source: { bvid: 'BV1TDyazeEuY', part: 2 }, workDir: dir, output,
    update() {}, signal: new AbortController().signal });
  const stream = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_streams',
    '-of', 'json', output])).streams[0];
  assert.equal(stream.start_pts, 0);
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', output, '-map', '0:a:0', '-f', 's16le', '-']);
  let sample = 0;
  while (sample < pcm.length / 2 && Math.abs(pcm.readInt16LE(sample * 2)) < 500) sample++;
  assert.ok(Math.abs(sample / 48000 - 0.25) < 0.002, 'first audible tone at 250 ms');
});

test('a delayed AAC stream with sustained 60 fps picture is ineligible for local correction', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-mixed-timing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  publicTracks(dir, ['mixed', '852x480', '60'], 3);
  const path = join(dir, 'mixed.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-i', join(dir, 'sample.mp4'), '-itsoffset', '0.12',
    '-i', join(dir, 'sound.m4a'), '-c', 'copy', path]);
  assert.equal(await createImporter({ nativeVideo: true }).canRepairTiming(path, new AbortController().signal), false);
});

test('local timing repair keeps original pictures and validates the corrected candidate without a fetch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-local-repair-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  publicTracks(dir, ['native', '852x480', '30'], 3);
  const path = join(dir, 'retained.mp4'), output = join(dir, 'corrected.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-i', join(dir, 'sample.mp4'), '-itsoffset', '0.12',
    '-i', join(dir, 'sound.m4a'), '-c', 'copy', path]);
  const before = await readFile(path);
  let downloads = 0;
  const fetch = () => { downloads++; throw Error('unexpected download'); };
  const options = { nativeVideo: true, fetch };
  const signal = new AbortController().signal;
  const expired = join(dir, 'expired.mp4');
  await assert.rejects(createImporter(options).repairTiming(path, expired, 3, signal, () => {}, () => false));
  await assert.rejects(readFile(expired), { code: 'ENOENT' });
  await createImporter(options).repairTiming(path, output, 3, signal, () => {});
  const starts = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', output])).streams;
  assert.deepEqual(starts.map(s => s.start_pts), [0, 0]);
  const pictureHash = file => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v', '-c', 'copy', '-f', 'hash', '-'], { encoding: 'utf8' });
  assert.equal(pictureHash(path), pictureHash(output));
  const badEncoder = join(dir, 'bad-encoder');
  await writeFile(badEncoder, '#!/bin/sh\nfor last do :; done\n[ "$last" != "-" ] || exec ffmpeg "$@"\ncp "$BAD_OUTPUT" "$last"\n', { mode: 0o700 });
  await assert.rejects(createImporter({ ...options, env: { ...process.env, BAD_OUTPUT: path }, ffmpeg: badEncoder })
    .repairTiming(path, join(dir, 'invalid.mp4'), 3, signal, () => {}));
  const truncated = join(dir, 'short-audio.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-i', output, '-t', '1.5', '-i', output, '-map', '0:v', '-map', '1:a', '-c', 'copy', truncated]);
  await assert.rejects(createImporter({ ...options, env: { ...process.env, BAD_OUTPUT: truncated }, ffmpeg: badEncoder })
    .repairTiming(path, join(dir, 'incomplete.mp4'), 3, signal, () => {}));
  assert.equal(downloads, 0);
  assert.deepEqual(await readFile(path), before);
});

test('a converted Room and a cache hit show the dimensions of the selected file after refresh', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-source-quality-'));
  const { importer, downloads } = publicTracks(dir, ['portrait', '480x852', '30']);
  const source = { bvid: 'BV1TDyazeEuY', part: 2 };
  let rooms = openRooms(dir, importer, { now: Date.now });
  t.after(async () => { await rooms.close(); await rm(dir, { recursive: true, force: true }); });
  const ids = [];
  for (let index = 0; index < 2; index++) {
    const { room } = rooms.submit(source, randomUUID());
    ids.push(room.id);
    for (let tries = 0; rooms.getPaired(room.id).status !== 'ready'; tries++) {
      assert.ok(tries < 250);
      await delay(20);
    }
    assert.deepEqual(rooms.getPaired(room.id).sourceQuality, { width: 852, height: 480 });
  }
  assert.equal(downloads.length, 2);
  await rooms.close();
  rooms = openRooms(dir, importer, { now: Date.now });
  for (const id of ids) assert.deepEqual(rooms.getPaired(id).sourceQuality, { width: 852, height: 480 });
});

test('two pre-upgrade Rooms prepare one cached portrait rendition, including across restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-cached-'));
  const source = { bvid: 'BV1TDyazeEuY', part: 2 };
  const options = { now: Date.now };
  publicTracks(dir, ['old', '480x852', '25']);
  let rooms = openRooms(dir, async ({ output }) => {
    execFileSync('ffmpeg', ['-v', 'error', '-i', join(dir, 'sample.mp4'), '-i', join(dir, 'sound.m4a'), '-c', 'copy', output]);
    return 1;
  }, options);
  t.after(async () => { await rooms.close(); await rm(dir, { recursive: true, force: true }); });
  const ids = [rooms.submit(source, randomUUID()).room.id, rooms.submit(source, randomUUID()).room.id];
  for (const id of ids) {
    for (let count = 0; rooms.getPaired(id).status !== 'ready'; count++) {
      assert.ok(count < 200);
      await delay(10);
    }
  }
  const original = await rooms.pairedSource(ids[0], 1);
  await rooms.close();
  const db = new DatabaseSync(join(dir, 'rooms.sqlite'));
  db.exec('ALTER TABLE private_sources DROP COLUMN prepared');
  db.close();
  const importer = createImporter({ fetch() { throw new Error('Cached import contacted the upstream'); } });
  rooms = openRooms(dir, importer, options);
  const converted = await Promise.all(ids.map(id => rooms.pairedSource(id, 1)));
  assert.notEqual(converted[0].path, original.path);
  assert.equal(converted[0].path, converted[1].path);
  const picture = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_streams',
    '-of', 'json', converted[0].path])).streams[0];
  assert.deepEqual([picture.width, picture.height, picture.r_frame_rate], [852, 480, '30/1']);
  await rooms.close();
  rooms = openRooms(dir, importer, options);
  assert.equal((await rooms.pairedSource(ids[0], 1)).path, converted[0].path);
  assert.deepEqual(await readdir(join(dir, 'paired/work')), []);
});

test('switching to a publisher without 25 fps re-prepares the complete cached source locally', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-publisher-change-'));
  const { importer } = publicTracks(dir, ['broadcast', '852x480', '25']);
  const source = { bvid: 'BV1TDyazeEuY', part: 2 };
  let rooms = openRooms(dir, importer, { now: Date.now });
  t.after(async () => { await rooms.close(); await rm(dir, { recursive: true, force: true }); });
  const id = rooms.submit(source, randomUUID()).room.id;
  for (let i = 0; rooms.getPaired(id).status !== 'ready'; i++) {
    assert.ok(i < 200);
    await delay(10);
  }
  const rate = path => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=r_frame_rate', '-of', 'csv=p=0', path], { encoding: 'utf8' }).trim();
  assert.equal(rate((await rooms.pairedSource(id, 1)).path), '25/1');
  await rooms.close();
  rooms = openRooms(dir, createImporter({ supports25Fps: false,
    fetch() { throw new Error('upstream unavailable'); } }), { now: Date.now });
  assert.equal(rate((await rooms.pairedSource(id, 1)).path), '30/1');
});

test('anonymous progressive MP4 and DASH refer to the requested part and contain complete tracks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-progressive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = largeOpeningMovie(dir);
  const bytes = await readFile(file);
  for (const [name, metadata, error] of [
    ['complete', {}, null], ['different part', { cid: 19 }, 'part'],
    ['preview', { is_preview: 1 }, 'access'], ['incomplete', { timelength: 100 }, 'access'],
    ['segments', { durl: [{}, {}] }, 'missing-tracks'],
  ]) {
    await t.test(name, async () => {
      const attempted = [];
      const importer = createImporter({ nativeVideo: true, fetch: async url => {
        if (url.pathname.endsWith('/view')) return Response.json({ code: 0, data: {
          title: 'Synthetic', pages: [{ page: 2, cid: 20, duration: 1 }] } });
        if (url.pathname.endsWith('/playurl')) {
          assert.equal(url.searchParams.get('cid'), '20');
          assert.equal(url.searchParams.get('qn'), '64');
          const data = url.searchParams.get('fnval') === '1' ? { quality: 64, timelength: 1000,
            durl: [{ order: 1, size: bytes.length, url: 'https://public.bilivideo.com/movie' }], ...metadata } :
            { accept_quality: [64], dash: {} };
          return Response.json({ code: 0, data });
        }
        attempted.push(url.href);
        return new Response(bytes);
      } });
      const output = join(dir, 'ready.mp4');
      const importing = importer({ source: { bvid: 'BV1TDyazeEuY', part: 2 }, workDir: dir, output,
        update() {}, signal: new AbortController().signal });
      if (error) {
        await assert.rejects(importing, { code: error });
        assert.deepEqual(attempted, []);
      } else {
        await importing;
        assert.deepEqual(attempted, ['https://public.bilivideo.com/movie']);
        const packets = path => execFileSync('ffprobe', ['-v', 'error', '-show_packets', '-show_data_hash', 'sha256',
          '-show_entries', 'packet=stream_index,pts_time,dts_time,data_hash', '-of', 'compact', path]).toString();
        assert.equal(packets(output), packets(file));
        assert.deepEqual(await readFile(output), bytes);
      }
    });
  }
});

test('a stale, incomplete or inaccessible progressive rendition falls back to complete private SD', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-fallback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  publicTracks(dir, ['standard', '640x480', '24'], 2);
  const picture = await readFile(join(dir, 'sample.mp4')), audio = await readFile(join(dir, 'sound.m4a'));
  const base = 'https://public.bilivideo.com/';
  for (const problem of ['wrong cid', 'preview', 'no audio', 'expired', 'redirect', 'too large']) {
    await t.test(problem, async () => {
      const output = join(dir, problem + '.mp4');
      const paths = [];
      const importer = createImporter({ runtime: { nativeVideo: true }, fetch: async url => {
        if (url.pathname.endsWith('/view')) return Response.json({ code: 0, data: {
          title: 'Synthetic', pages: [{ page: 2, cid: 20, duration: 2 }] } });
        if (url.pathname.endsWith('/playurl')) {
          assert.equal(url.searchParams.get('cid'), '20');
          const data = url.searchParams.get('fnval') === '1' ? { cid: problem === 'wrong cid' ? 10 : 20,
            quality: 64, timelength: 2000, is_preview: Number(problem === 'preview'), durl: [{ url: base + 'single' }] } :
            { accept_quality: [64], dash: { duration: 2, video: [
              { id: 64, codecs: 'hev1.1.6', width: 1280, height: 720, baseUrl: base + 'conversion' },
              { id: 32, codecs: 'avc1.42', width: 640, height: 480, baseUrl: base + 'v' }],
            audio: [{ codecs: 'mp4a.40.2', baseUrl: base + 'a' }] } };
          return Response.json({ code: 0, data });
        }
        paths.push(url.pathname);
        assert.equal(url.origin + '/', base);
        if (url.pathname === '/single' && problem === 'redirect') {
          return new Response(null, { status: 302, headers: { Location: 'https://untrusted.example/sample' } });
        }
        if (url.pathname === '/single' && problem === 'expired') return new Response(null, { status: 403 });
        if (url.pathname === '/single' && problem === 'too large') {
          return new Response('x', { headers: { 'Content-Length': String(512 * 1024 * 1024 + 1) } });
        }
        return new Response(url.pathname === '/a' ? audio : picture);
      } });
      await importer({ source: { bvid: 'BV1TDyazeEuY', part: 2 }, workDir: dir, output,
        update() {}, signal: new AbortController().signal });
      assert.deepEqual(paths, [...(['wrong cid', 'preview'].includes(problem) ? [] : ['/single']), '/v', '/a']);
      const video = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height,r_frame_rate', '-of', 'json', output])).streams[0];
      assert.deepEqual([video.width, video.height, video.r_frame_rate], [640, 480, '24/1']);
    });
  }
});

test('rolling back the HD publisher preserves a held generation and shares the local conversion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-hd-rollback-'));
  const source = { bvid: 'BV1TDyazeEuY', part: 2 };
  const { importer, downloads } = publicTracks(dir, ['hd', '1280x720', '24'], 1, true, true);
  let rooms = openRooms(dir, importer, { now: Date.now });
  t.after(async () => { await rooms.close(); await rm(dir, { recursive: true, force: true }); });
  const ids = Array.from({ length: 3 }, () => rooms.submit(source, randomUUID()).room.id);
  for (const id of ids) {
    await t.waitFor(() => assert.match(rooms.getPaired(id).status, /^(ready|failed)$/),
      { interval: 50, timeout: 15_000 });
    const room = rooms.getPaired(id);
    assert.equal(room.status, 'ready', room.error?.code);
  }
  const original = (await rooms.pairedSource(ids[0], 1)).path;
  const bytes = await readFile(original);
  const reader = rooms.holdSource(ids[0]);
  await rooms.close();
  rooms = openRooms(dir, createImporter({ supports25Fps: true, fetch() { assert.fail('rollback contacted upstream'); } }),
    { now: Date.now });
  const replacements = await Promise.all(ids.slice(1).map(id => rooms.pairedSource(id, 1)));
  assert.deepEqual(downloads, ['/selected-video', '/selected-audio']);
  assert.equal(replacements[0].path, replacements[1].path);
  assert.notEqual(replacements[0].path, original);
  assert.ok(bytes.equals(await readFile(original)));
  const size = path => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries',
    'stream=width,height', '-of', 'csv=p=0:s=x', path], { encoding: 'utf8' }).trim();
  assert.equal(size(original), '1280x720');
  assert.equal(size(replacements[0].path), '852x480');
  rooms.releaseSource(ids[0], reader);
});

test('new Rooms recover progressive HD while a parked Room retains its SD file and position', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-room-quality-'));
  const source = { bvid: 'BV1TDyazeEuY', part: 2 };
  const legacy = publicTracks(dir, ['native-30', '852x480', '30'], 1);
  let rooms = openRooms(dir, legacy.importer, { now: Date.now });
  t.after(async () => { await rooms.close(); await rm(dir, { recursive: true, force: true }); });
  async function newRoom() {
    const id = rooms.submit(source, randomUUID()).room.id;
    await t.waitFor(() => assert.equal(rooms.getPaired(id).status, 'ready'), { timeout: 15_000 });
    return { id, path: (await rooms.pairedSource(id, 1)).path };
  }
  const sd = await newRoom();
  const saved = Date.now();
  rooms.saveParkedRoom(sd.id, 0.5, saved);
  await rooms.close();
  const hd = join(dir, 'progressive.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=24',
    '-f', 'lavfi', '-i', 'sine=sample_rate=48000', '-t', '1', '-c:v', 'libx264', '-bf', '0', '-c:a', 'aac', hd]);
  let transfers = 0, rights = {};
  rooms = openRooms(dir, createImporter({ nativeVideo: true, fetch: async url => {
    if (url.pathname.endsWith('/view')) return Response.json({ code: 0, data: { title: 'Synthetic', rights,
      pages: [{ page: 2, cid: 20, duration: 1 }] } });
    if (url.pathname.endsWith('/playurl')) return Response.json({ code: 0, data:
      url.searchParams.get('fnval') === '1' ? { cid: 20, quality: 64, timelength: 1000,
        durl: [{ url: 'https://public.bilivideo.com/movie' }] } :
        { cid: 20, dash: { video: [{ id: 32, width: 852, height: 480 }] } } });
    transfers++;
    return new Response(await readFile(hd));
  } }), { now: Date.now });
  rights = { is_stein_gate: 1, pay: 1 };
  const denied = rooms.submit(source, randomUUID()).room.id;
  await t.waitFor(() => assert.equal(rooms.getPaired(denied).status, 'failed'), { timeout: 5000 });
  assert.equal(rooms.getPaired(denied).error.code, 'format');
  assert.equal(transfers, 0);
  rights = {};
  if (process.getuid?.() > 0) {
    await chmod(dirname(sd.path), 0o500);
    try { assert.equal((await newRoom()).path, sd.path); }
    finally { await chmod(dirname(sd.path), 0o700); }
    assert.equal(transfers, 1, 'HD installation failed with SD still usable');
    transfers = 0;
  }
  const upgraded = await newRoom();
  assert.notEqual(upgraded.path, sd.path);
  assert.equal(transfers, 1);
  assert.equal((await newRoom()).path, upgraded.path);
  assert.equal(transfers, 1);
  assert.equal((await rooms.pairedSource(sd.id, 1)).path, sd.path);
  assert.equal(rooms.parkedRoom(sd.id).position, 0.5);
  assert.equal(rooms.parkedRoom(sd.id).stoppedAt, saved);
});

test('only a conclusive per-part SD check suppresses HD retries until exactly 24 hours', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-quality-ttl-'));
  const base = 'https://public.bilivideo.com/';
  const day = 86_400_000, start = 1_800_000_000_000;
  let time = start, outcome = 'sd', checks = 0;
  const legacy = publicTracks(dir, ['native-30', '852x480', '30']);
  let rooms = openRooms(dir, legacy.importer, { now: () => time });
  t.after(async () => { await rooms.close(); await rm(dir, { recursive: true, force: true }); });
  async function newRoom(part = 2) {
    const id = rooms.submit({ bvid: 'BV1TDyazeEuY', part }, randomUUID()).room.id;
    await t.waitFor(() => assert.equal(rooms.getPaired(id).status, 'ready'), { timeout: 15_000 });
    return { id, path: (await rooms.pairedSource(id, 1)).path };
  }
  const sd = await newRoom();
  rooms.saveParkedRoom(sd.id, 0.4, start);
  const reader = rooms.holdSource(sd.id);
  const movie = await readFile(sd.path);
  const hdMovie = await readFile(largeOpeningMovie(dir));
  const hevc = join(dir, 'sd-hevc.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-i', sd.path, '-c:v', 'libx265',
    '-x265-params', 'pools=1:frame-threads=1:log-level=error', '-c:a', 'copy', hevc]);
  const sdMovie = await readFile(hevc);
  const blocked = Promise.withResolvers(), unblock = Promise.withResolvers();
  const importer = createImporter({ nativeVideo: true, fetch: async url => {
    if (url.pathname.endsWith('/view')) {
      if (url.searchParams.get('bvid') === 'BV1TDyazeEuZ') {
        blocked.resolve();
        await unblock.promise;
        throw new Error('unrelated offline transfer finished');
      }
      checks++;
      if (outcome === 'timeout') throw new DOMException('deadline', 'TimeoutError');
      return Response.json({ code: 0, data: { title: 'Synthetic',
        pages: [1, 2].map(page => ({ page, cid: page * 10, duration: 1 })) } });
    }
    if (url.pathname.endsWith('/playurl')) {
      const cid = Number(url.searchParams.get('cid'));
      return Response.json({ code: 0, data: url.searchParams.get('fnval') === '1' ?
        { cid, quality: ['interrupted', 'inconsistent'].includes(outcome) ? 64 : 32, timelength: 1000, durl: [{ url: base + 'movie', size: sdMovie.length }] } :
        { cid, dash: { duration: 1, video: [{ id: outcome === 'mislabeled HD' ? 64 : 32, width: 852, height: 480, codecs: 'avc1.42', baseUrl: base + 'video' }],
          audio: [{ codecs: 'mp4a.40.2', baseUrl: base + 'audio' }] } } });
    }
    if (url.pathname === '/movie') return new Response(outcome === 'interrupted' ? sdMovie.subarray(0, 500) : sdMovie);
    if (outcome === 'mislabeled HD' && url.pathname === '/video') return new Response(hdMovie);
    return new Response(movie);
  } });
  async function restart() {
    await rooms.close();
    rooms = openRooms(dir, importer, { now: () => time });
  }
  await restart();
  time += 25_000;
  const checked = time;
  assert.equal((await newRoom()).path, sd.path);
  assert.equal(checks, 1);
  rooms.submit({ bvid: 'BV1TDyazeEuZ', part: 2 }, randomUUID());
  await blocked.promise;
  try {
    const replay = rooms.submit({ bvid: 'BV1TDyazeEuY', part: 2 }, randomUUID()).room.id;
    await t.waitFor(() => assert.equal(rooms.getPaired(replay).status, 'ready'), { timeout: 1500 });
    assert.equal((await rooms.pairedSource(replay, 1)).path, sd.path);
  } finally { unblock.resolve(); }
  time = checked + day - 1;
  await restart();
  assert.equal((await newRoom()).path, sd.path);
  assert.equal(checks, 1, 'restart and replay retain the original expiry');
  await newRoom(1);
  assert.equal(checks, 2, 'another part has its own check');
  time++;
  for (const result of ['timeout', 'interrupted', 'inconsistent', 'sd']) {
    outcome = result;
    const before = checks;
    assert.equal((await newRoom()).path, sd.path);
    assert.equal(checks, before + 1, result + ' starts a fresh check');
  }
  const db = new DatabaseSync(join(dir, 'rooms.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT latestEnd FROM private_sources JOIN room_sources ON sourceId = id WHERE roomId = ?')
      .get(sd.id).latestEnd, start);
  } finally { db.close(); }
  assert.deepEqual(await readFile(sd.path), movie);
  time += day;
  outcome = 'mislabeled HD';
  const recovered = await newRoom();
  assert.notEqual(recovered.path, sd.path);
  const width = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width',
    '-of', 'csv=p=0', recovered.path], { encoding: 'utf8' }).trim();
  assert.equal(width, '1280');
  rooms.releaseSource(sd.id, reader);
});

test('cold progressive SD verifies DASH pictures with a bounded range and dates its cached result', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-quality-range-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const movie = join(dir, 'sd.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x480:r=24',
    '-f', 'lavfi', '-i', 'sine=sample_rate=48000', '-t', '1', '-c:v', 'libx264', '-bf', '0',
    '-c:a', 'aac', '-movflags', '+faststart', movie]);
  const bytes = await readFile(movie);
  const free = Buffer.alloc(1024 * 1024);
  free.writeUInt32BE(free.length);
  free.write('free', 4);
  const dash = Buffer.concat([bytes, free]);
  const transfers = [];
  const mdat = bytes.indexOf(Buffer.from('mdat'));
  assert.ok(mdat > 4);
  const emptyVideo = Buffer.from(bytes.subarray(0, mdat + 4));
  emptyVideo.writeUInt32BE(8, mdat - 4);
  let empty = '';
  let checks = 0;
  const base = 'https://public.bilivideo.com/';
  const importer = createImporter({ nativeVideo: true, fetch: async (url, options) => {
    if (url.pathname.endsWith('/view')) {
      checks++;
      return Response.json({ code: 0, data: { pages: [{ page: 1, cid: 10, duration: 1 }] } });
    }
    if (url.pathname.endsWith('/playurl')) return Response.json({ code: 0, data:
      url.searchParams.get('fnval') === '1' ? { cid: 10, quality: 32, timelength: 1000, durl: [{ url: base + 'movie' }] } :
        { cid: 10, dash: { duration: 1, video: ['one', 'two'].map(name => ({ id: 32, width: 640, height: 480, codecs: 'avc1.42', baseUrl: base + name })),
          audio: [{ codecs: 'mp4a.40.2', baseUrl: base + 'audio' }] } } });
    if (url.pathname === '/movie') {
      transfers.push(bytes.length);
      return new Response(empty === 'progressive' ? emptyVideo : bytes);
    }
    assert.ok(['/one', '/two'].includes(url.pathname));
    if (empty === 'DASH') return new Response(emptyVideo);
    const end = Number(/^bytes=0-(\d+)$/.exec(options.headers.Range)?.[1] ?? dash.length - 1);
    transfers.push(end + 1);
    return new Response(dash.subarray(0, end + 1), { status: 206, headers: {
      'Content-Range': 'bytes 0-' + end + '/' + dash.length, 'Content-Length': String(end + 1) } });
  } });
  const rooms = openRooms(dir, importer, { now: Date.now });
  t.after(() => rooms.close());
  for (let i = 0; i < 2; i++) {
    const id = rooms.submit({ bvid: 'BV1TDyazeEuY', part: 1 }, randomUUID()).room.id;
    await t.waitFor(() => assert.equal(rooms.getPaired(id).status, 'ready'), { timeout: 5000 });
  }
  assert.equal(checks, 1);
  assert.deepEqual(transfers, [bytes.length, 256 * 1024, 256 * 1024]);
  empty = 'DASH';
  for (let i = 0; i < 2; i++) {
    const id = rooms.submit({ bvid: 'BV1TDyazeEuZ', part: 1 }, randomUUID()).room.id;
    await t.waitFor(() => assert.equal(rooms.getPaired(id).status, 'ready'), { timeout: 5000 });
  }
  assert.equal(checks, 3, 'complete DASH responses with headers but no decodable picture are inconclusive');
  empty = 'progressive';
  for (let i = 0; i < 2; i++) {
    const id = rooms.submit({ bvid: 'BV1TDyazeEuZ', part: 1 }, randomUUID()).room.id;
    await t.waitFor(() => assert.equal(rooms.getPaired(id).status, 'ready'), { timeout: 5000 });
  }
  assert.equal(checks, 5, 'a header-only progressive response cannot date an SD check either');
});

test('cold import checks later DASH files for HD before choosing the best SD alternative', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-later-hd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = 'https://public.bilivideo.com/';
  const tracks = {};
  for (const [path, geometry] of [['movie', '640x360'], ['one', '852x480'], ['two', '1280x720']]) {
    const movie = join(dir, path + '.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=' + geometry + ':r=24',
      '-f', 'lavfi', '-i', 'sine=sample_rate=48000', '-t', '1', '-c:v', 'libx264', '-bf', '0', '-c:a', 'aac', movie]);
    tracks['/' + path] = await readFile(movie);
  }
  const importer = createImporter({ nativeVideo: true, fetch: async url => {
    if (url.pathname.endsWith('/view')) return Response.json({ code: 0, data: { pages: [{ page: 1, cid: 10, duration: 1 }] } });
    if (url.pathname.endsWith('/playurl')) return Response.json({ code: 0, data:
      url.searchParams.get('fnval') === '1' ? { cid: 10, quality: 32, timelength: 1000, durl: [{ url: base + 'movie' }] } :
        { cid: 10, dash: { duration: 1, video: ['one', 'two'].map(name => ({ id: 32, width: 640, height: 360,
          codecs: 'avc1.42', baseUrl: base + name })), audio: [{ codecs: 'mp4a.40.2', baseUrl: base + 'movie' }] } } });
    return new Response(tracks[url.pathname]);
  } });
  const output = join(dir, 'ready.mp4');
  const downloads = [];
  await importer({ source: { bvid: 'BV1TDyazeEuY', part: 1 }, workDir: dir, output,
    update(event) { if (event.readDownload) downloads.push(event.readDownload); }, signal: new AbortController().signal });
  assert.deepEqual(downloads.map(read => read().kind), ['movie', 'video', 'video', 'audio'],
    'a full response to a probe request counts as a transfer');
  const hashes = path => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_packets',
    '-show_entries', 'packet=data_hash', '-show_data_hash', 'sha256', '-of', 'compact', path]);
  assert.ok(hashes(output).equals(hashes(join(dir, 'two.mp4'))), 'the later original 720p packets survive');
});

test('ordinary separate tracks admit the source after bounded opening decode', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bounded-admission-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, 'commands');
  const wrappers = {};
  for (const tool of ['ffmpeg', 'ffprobe']) {
    wrappers[tool] = join(dir, tool);
    await writeFile(wrappers[tool], '#!/bin/sh\necho "$@" >> "$COMMAND_LOG"\nexec ' + tool + ' "$@"\n', { mode: 0o700 });
  }
  const { importer } = publicTracks(dir, ['reordered-rounded', '1280x720', '30'], 3, true, true, {
    ...wrappers, env: { ...process.env, COMMAND_LOG: log },
  });
  const output = join(dir, 'ready.mp4');
  await importer({ source: { bvid: 'BV1TDyazeEuY', part: 2 }, workDir: dir, output,
    update() {}, signal: new AbortController().signal });
  const commands = (await readFile(log, 'utf8')).trim().split('\n');
  assert.ok(!commands.some(line => line.includes('-show_frames') && !line.includes('-read_intervals')), 'no unbounded frame decode');
  assert.ok(commands.some(line => line.includes('-show_frames') && line.includes('-read_intervals')), 'decode the opening');
  assert.ok(commands.some(line => line.includes('packet=') && !line.includes('-read_intervals')), 'inspect the full packet timeline');
});

for (const defect of ['picture', 'color']) test('late ' + defect + ' change is independently diagnosed and repaired at opening quality', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rtc-late-picture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ffmpeg = args => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: dir });
  for (const [name, size] of [['opening', '1280x720'], ['later', defect === 'picture' ? '640x360' : '1280x720']]) {
    const pattern = defect === 'color' ? 'color=c=0xb46845:s=' : 'testsrc2=s=';
    ffmpeg(['-f', 'lavfi', '-i', pattern + size + ':r=24:d=1', '-c:v', 'libx264',
      '-threads:v', '1', '-bf', '0', ...(defect === 'color' ? ['-x264-params',
        'colorprim=' + (name === 'later' ? 'smpte432' : 'bt709') + ':transfer=bt709:colormatrix=bt709'] : []), name + '.mp4']);
  }
  await writeFile(join(dir, 'list'), "file 'opening.mp4'\nfile 'later.mp4'\n");
  ffmpeg(['-f', 'concat', '-safe', '1', '-i', 'list', '-f', 'lavfi', '-i', 'sine=r=48000:d=2',
    '-c:v', 'copy', '-c:a', 'aac', 'retained.mp4']);
  const original = join(dir, 'retained.mp4'), output = join(dir, 'fixed.mp4');
  const { output: path } = await importTailMovie(dir, { movie: original, sound: 2, listedMs: 2000 }, { runtime: { nativeVideo: true } });
  assert.ok((await readFile(original)).equals(await readFile(path)), 'late defect passes ordinary admission');
  const importer = createImporter({ nativeVideo: true, fetch: () => assert.fail('no redownload') });
  const signal = new AbortController().signal;
  assert.equal(await importer.diagnoseInterruption(path, signal, 0.96), defect);
  await importer.repairPlayback(path, output, 2, signal, () => {}, defect);
  assert.equal(await importer.diagnoseInterruption(output, signal, 0.96), 'original');
  assert.deepEqual(await importer.inspectDimensions(output, signal), { width: 1280, height: 720 });
  if (defect === 'color') {
    const sd = join(dir, 'authorized-480p.mp4');
    await importer.repairPlayback(path, sd, 2, signal, () => {}, 'color-480p');
    const frames = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_frames', '-show_entries', 'frame=width,height,color_primaries', '-of', 'json', sd])).frames;
    assert.ok(frames.length >= 48 && frames.every(f => f.width === 852 && f.height === 480 && f.color_primaries === 'bt709'));
    const rgb = (file, at) => ffmpeg(['-ss', at, '-i', file, '-frames:v', '1',
      '-vf', 'crop=2:2:(iw-2)/2:(ih-2)/2', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']).subarray(0, 3);
    const nativeLate = rgb(output, '1.5');
    const sdLate = rgb(sd, '1.5');
    assert.ok(nativeLate[0] - rgb(output, '0.5')[0] > 6, 'normalize the later primaries on the same color patch');
    assert.ok(sdLate.every((channel, i) => Math.abs(channel - nativeLate[i]) <= 4), 'retain the late color transform at 480p');
  }
  const probe = join(dir, 'busy-probe');
  await writeFile(probe, '#!/bin/sh\ncase " $* " in *" -show_frames "*) exit 75;; esac\nexec ffprobe "$@"\n', { mode: 0o700 });
  const busy = createImporter({ nativeVideo: true, ffprobe: probe });
  await assert.rejects(busy.repairPlayback(path, join(dir, 'busy.mp4'), 2, signal, () => {}, defect), { code: 75 });
  const pcm = file => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a', '-f', 'hash', '-']);
  assert.ok(pcm(output).equals(pcm(path)));
});

test('equal-length tracks with a missing middle AAC unit require deep inspection', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rtc-audio-gap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { importer } = publicTracks(dir, ['hd', '1280x720', '25'], 4, true, true);
  const ffmpeg = args => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: dir });
  ffmpeg(['-i', 'sound.m4a', '-c:a', 'copy', '-bsf:a', 'noise=drop=eq(n\\,80)', 'gap.m4a']);
  await rename(join(dir, 'gap.m4a'), join(dir, 'sound.m4a'));
  ffmpeg(['-i', 'sample.mp4', '-i', 'sound.m4a', '-c', 'copy', 'movie.mp4']);
  const path = join(dir, 'movie.mp4'), signal = new AbortController().signal;
  await assert.rejects(importTailMovie(dir, { movie: path, sound: 4, listedMs: 4000 },
    { runtime: { nativeVideo: true } }));
  await assert.rejects(importer({ source: { bvid: 'BV1TDyazeEuY', part: 2 }, workDir: dir,
    output: join(dir, 'dash.mp4'), update() {}, signal }));
  assert.equal(await importer.diagnoseInterruption(path, signal, 1.68), 'audio');
  const fixed = join(dir, 'corrected.mp4');
  await importer.repairPlayback(path, fixed, 4, signal, () => {}, 'audio');
  assert.equal(await importer.diagnoseInterruption(fixed, signal, 1.68), 'original');
  const picture = file => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v', '-c:v', 'copy', '-f', 'hash', '-']);
  assert.ok(picture(path).equals(picture(fixed)));
});

test('short forward AAC gaps retain the original 720p tracks and packet times on both import paths', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rtc-forward-aac-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtime = { nativeVideo: true, supportsAudioGaps: true };
  const { importer } = publicTracks(dir, ['hd', '1280x720', '25'], 7.04, true, true, { runtime });
  const ffmpeg = args => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: dir });
  ffmpeg(['-f', 'lavfi', '-i', 'sine=r=44100:d=6.82', '-c:a', 'aac', 'regular.m4a']);
  const make = expression => {
    ffmpeg(['-i', 'regular.m4a', '-c', 'copy', '-bsf:a', 'setts=ts=PTS+' + expression, 'sound.m4a']);
    ffmpeg(['-i', 'sample.mp4', '-i', 'sound.m4a', '-c', 'copy', 'movie.mp4']);
  };
  const packets = (file, stream) => execFileSync('ffprobe', ['-v', 'error', '-select_streams', stream,
    '-show_packets', '-show_data_hash', 'sha256', '-show_entries', 'packet=pts_time,dts_time,data_hash',
    '-of', 'csv', file], { cwd: dir, encoding: 'utf8' });
  const movie = join(dir, 'movie.mp4'), signal = new AbortController().signal;
  const progressive = runtime => importTailMovie(dir, { movie, sound: 7.04, listedMs: 7040 }, { runtime });
  make('3438*gte(N\\,2)+2700*gte(N\\,142)+3100*gte(N\\,169)');
  await assert.rejects(progressive({ nativeVideo: true }), { code: 'format' });
  const { output } = await progressive(runtime);
  const dash = join(dir, 'dash.mp4');
  await importer({ source: { bvid: 'BV1TDyazeEuY', part: 2 }, workDir: dir, output: dash, update() {}, signal });
  for (const file of [output, dash]) {
    assert.equal(packets(file, 'v'), packets('sample.mp4', 'v'));
    assert.equal(packets(file, 'a'), packets('sound.m4a', 'a'));
    assert.equal(await importer.diagnoseInterruption(file, signal, 3.4), 'original');
  }
  for (const invalid of ['9238*gte(N\\,142)', '31*N', '3438*gte(N\\,2)+6000*gte(N\\,100)-500*gte(N\\,220)']) {
    make(invalid);
    await assert.rejects(progressive(runtime));
  }
});
