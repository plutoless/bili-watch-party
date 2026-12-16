import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeTailMovie, importTailMovie } from './progressive-tail-fixtures.mjs';

const runtime = { nativeVideo: true, supportsAudioTail: true };
test('a complete public P2 retains every picture and the authored audio through the end', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bv-progressive-tail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = makeTailMovie(dir);
  let proofs = 0;
  const { output, duration } = await importTailMovie(dir, fixture, { runtime, onVerifiedAudioTail() { proofs++; } });
  assert.equal(proofs, 1);
  assert.ok(Math.abs(duration - 61.718413) < 0.002);
  for (const track of ['v', 'a']) {
    const packets = path => execFileSync('ffprobe', ['-v', 'error', '-select_streams', track,
      '-show_packets', '-show_entries', 'packet=pts_time,dts_time,duration_time,data_hash', '-show_data_hash', 'sha256',
      '-of', 'compact', path]);
    assert.ok(packets(fixture.movie).equals(packets(output)), track + ' packet content and timestamps through EOF');
  }
  for (const [name, options, code] of [
    ['old publisher with injected MP4 tag', { runtime: { nativeVideo: true } }, 'missing-tracks'],
    ['preview', { progressive: { is_preview: 1 } }, 'access'],
    ['wrong part', { progressive: { cid: 19 } }, 'part'],
    ['wrong corroborating part', { dash: { cid: 19 } }, 'part'],
    ['preview corroboration', { dash: { is_preview: 1 } }, 'access'],
    ['unknown size', { listingSize: 0 }, 'missing-tracks'],
    ['truncated response', { response: (_, bytes) => new Response(bytes.subarray(0, -4096)) }, 'network'],
    ['truncated packet data at declared size', { response: (_, bytes) => new Response(bytes.subarray(0, -4096)),
      listingSize: (await readFile(fixture.movie)).length - 4096 }, 'missing-tracks'],
  ]) await t.test(name, async () => {
    await assert.rejects(importTailMovie(dir, fixture, { runtime, ...options, onVerifiedAudioTail: assert.fail }), { code });
  });
  await t.test('decoded audio has an interior hole', async () => {
    const broken = makeTailMovie(dir, { short: true, audioGap: true });
    await assert.rejects(importTailMovie(dir, broken, { runtime, onVerifiedAudioTail: assert.fail }), { code: 'missing-tracks' });
  });
});
