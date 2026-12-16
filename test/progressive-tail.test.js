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
  const authored = Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries',
    'stream=duration', '-of', 'csv=p=0', fixture.movie], { encoding: 'utf8' }).trim());
  assert.equal(duration, authored);
  assert.ok((await readFile(output)).equals(await readFile(fixture.movie)));
  for (const track of ['v', 'a']) {
    const packets = path => execFileSync('ffprobe', ['-v', 'error', '-select_streams', track,
      '-show_packets', '-show_entries', 'packet=pts_time,dts_time,duration_time,data_hash', '-show_data_hash', 'sha256',
      '-of', 'compact', path]);
    assert.ok(packets(fixture.movie).equals(packets(output)), track + ' packet content and timestamps through EOF');
  }
  await t.test('P2 with short DASH alternatives still uses the complete progressive file', async () => {
    const small = join(dir, 'separate-picture.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-i', fixture.movie, '-map', '0:v', '-c', 'copy', small]);
    const picture = await readFile(small);
    const video = [{ id: 32, width: 700, height: 480, codecs: 'avc1.42' }, { id: 16, width: 524, height: 360, codecs: 'avc1.42' },
      { id: 32, width: 700, height: 480, codecs: 'hev1.1' }, { id: 16, width: 524, height: 360, codecs: 'hev1.1' }]
      .map((track, i) => ({ ...track, baseUrl: 'https://public.bilivideo.com/v' + i }));
    await rm(output);
    let proof = false;
    await importTailMovie(dir, fixture, { runtime, onVerifiedAudioTail() { proof = true; },
      dash: { dash: { duration: 62, video, audio: [{ codecs: 'mp4a.40.2', baseUrl: 'https://public.bilivideo.com/a' }] } },
      response: (path, combined) => new Response(path === '/movie' ? combined : picture) });
    assert.equal(proof, true);
  });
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
  await t.test('a larger complete DASH winner carries none of the discarded progressive proof', async () => {
    const candidate = makeTailMovie(dir, { short: true });
    let chosen = false;
    await importTailMovie(dir, candidate, { runtime, onVerifiedAudioTail() { chosen = true; } });
    assert.equal(chosen, true);
    const larger = join(dir, 'larger.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=1280x720:r=25:d=5.72',
      '-c:v', 'libx264', '-threads:v', '1', larger]);
    const video = await readFile(larger);
    const data = { duration: 6, video: [{ codecs: 'avc1.42', width: 1280, height: 720, baseUrl: 'https://public.bilivideo.com/v' }],
      audio: [{ codecs: 'mp4a.40.2', baseUrl: 'https://public.bilivideo.com/a' }] };
    await rm(output, { force: true });
    const selected = await importTailMovie(dir, candidate, { runtime, dash: { dash: data },
      response: (path, bytes) => new Response(path === '/v' ? video : bytes), onVerifiedAudioTail: assert.fail });
    const width = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width',
      '-of', 'csv=p=0', selected.output], { encoding: 'utf8' }).trim();
    assert.equal(width, '1280');
  });
  await t.test('B-frame decode order preserves complete irregular presentation intervals', async () => {
    const candidate = makeTailMovie(dir, { short: true });
    const reordered = join(dir, 'reordered.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'smptebars=s=700x480:r=25:d=4', '-i', candidate.movie,
      '-map', '0:v', '-map', '1:a', '-vf', 'settb=1/16000,setpts=PTS-16*floor(N/31)',
      '-fps_mode', 'passthrough', '-enc_time_base:v', '1/16000', '-c:v', 'libx264', '-threads:v', '1',
      '-bf', '3', '-x264-params', 'b-adapt=0', '-video_track_timescale', '16000', '-c:a', 'copy', reordered]);
    await rm(output, { force: true });
    let proof = false;
    await importTailMovie(dir, { ...candidate, movie: reordered }, { runtime, onVerifiedAudioTail() { proof = true; } });
    assert.equal(proof, true);
  });
  for (const gap of ['videoGap', 'displacedDTS', 'audioGap']) await t.test(gap + ' leaves uncovered source time', async () => {
    const broken = makeTailMovie(dir, { short: true, [gap]: true });
    if (gap === 'audioGap') {
      const rows = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_frames',
        '-show_entries', 'frame=pts,nb_samples', '-of', 'csv=p=0', broken.movie], { encoding: 'utf8' })
        .trim().split('\n').map(line => line.split(',').map(Number));
      assert.ok(rows.some(([pts], i) => i && pts - rows[i - 1][0] - rows[i - 1][1] >= 1024),
        'one encoded AAC access unit is genuinely absent');
    }
    await assert.rejects(importTailMovie(dir, broken, { runtime, onVerifiedAudioTail: assert.fail }), { code: 'missing-tracks' });
  });
  await t.test('bounded AAC timestamp steps retain the actual samples', async () => {
    const stepped = makeTailMovie(dir, { short: true, audioStep: true });
    let proof = false;
    await importTailMovie(dir, stepped, { runtime, onVerifiedAudioTail() { proof = true; } });
    assert.equal(proof, true);
  });
});
