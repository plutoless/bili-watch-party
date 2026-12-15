// Run in the final AMD64 App image as its service user with networking disabled.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchOpeningReader, openingSourceIdentity } from '../src/opening-native.js';
import { readOpeningRecord } from '../src/opening-reader-frame.js';
import { startRtcProfile } from '../src/rtc-profile.js';

const bundle = '/opt/bili-rtc';
const manifest = JSON.parse(readFileSync(join(bundle, 'runtime.json')));
const artifacts = Object.fromEntries(Object.keys(manifest.files).map(name => [name, join(bundle, name)]));
const directory = await mkdtemp(join(tmpdir(), 'rtc-rates-'));
async function check(rate, secondPTS) {
  const mediaPath = join(directory, rate.replace('/', '-') + '.mp4');
  execFileSync('/usr/bin/ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=852x480:r=' + rate,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '1', '-map', '0:v', '-map', '1:a',
    '-c:v', 'libx264', '-threads:v', '1', '-bf', '0', '-pix_fmt', 'yuv420p', '-colorspace', 'bt709',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', '-c:a', 'aac', mediaPath]);
  const hash = () => createHash('sha256').update(readFileSync(mediaPath)).digest('hex');
  const original = hash();
  const input = { mediaPath, sourceIdentity: openingSourceIdentity(mediaPath), signal: AbortSignal.timeout(10_000) };
  let stop;
  const reader = launchOpeningReader({ ...input, ownCursor: close => { stop = close; } }, artifacts.reader, bundle);
  const records = [];
  try {
    for (let i = 0; i < manifest.profile.initialRecordCount; i++) {
      reader.stdin.write('N');
      const record = await readOpeningRecord(reader.stdout, input.signal);
      assert.ok(record);
      records.push(record);
    }
  } finally {
    assert.equal(await stop(), true);
  }
  const prepare = (rows, target) => startRtcProfile({ input: { ...input, target }, records: rows,
    artifacts, profile: manifest.profile, duration: 1 }).result;
  if (secondPTS === undefined) {
    await assert.rejects(prepare(records), { code: 'unsupported-source' });
    console.log(rate, 'unsupported-source');
  } else {
    const opening = await prepare(records);
    const recovered = await prepare(records, { sample: 24000, pts: 500000 });
    assert.match(opening, /^[0-9a-f]{64}$/);
    assert.match(recovered, /^[0-9a-f]{64}$/);
    assert.notEqual(recovered, opening);
    await assert.rejects(prepare([]), error => error.code === undefined);
    const fd = openSync(mediaPath, 'r');
    try {
      const report = execFileSync(artifacts.publisher, ['--verify-raw-source-fd9'], {
        encoding: 'utf8', cwd: directory, env: { PATH: '/usr/bin:/bin', LD_LIBRARY_PATH: bundle },
        stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', fd],
        timeout: 8000, killSignal: 'SIGKILL',
      });
      assert.match(report, new RegExp('raw source 852x480 pts 0,' + secondPTS +
        ' frame [a-f0-9]{64},[a-f0-9]{64} pcm 0,480 [a-f0-9]{64},[a-f0-9]{64} color '));
      console.log(rate, 'opening and recovery profile accepted, native video PTS 0 and', secondPTS, 'µs, PCM samples 0 and 480');
    } finally {
      closeSync(fd);
    }
  }
  assert.equal(hash(), original);
  assert.equal(openingSourceIdentity(mediaPath), input.sourceIdentity);
}
try {
  await check('30/1', 33333);
  await check('30000/1001', 33367);
  await check('24/1');
} finally {
  await rm(directory, { recursive: true, force: true });
}
