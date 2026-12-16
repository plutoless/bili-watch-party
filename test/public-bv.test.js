import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openRooms } from '../src/rooms.js';
import { createImporter } from '../src/importer.js';
import { publicTracks, mediaCases, syntheticImport } from './public-bv-fixtures.mjs';

for (const row of mediaCases) {
  test('public DASH import prepares ' + row.join(' '), async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bv-format-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await syntheticImport(dir, row);
  });
}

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
