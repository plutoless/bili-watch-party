import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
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
