// Run in the final AMD64 App image as its service user with networking disabled.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { coldSteppedImport, largeOpeningMovie, makeSteppedMovie, mediaCases, syntheticImport } from './public-bv-fixtures.mjs';
import { createImporter } from '../src/importer.js';
import { importTailMovie, makeTailMovie } from './progressive-tail-fixtures.mjs';
import { withPublisherInput } from '../src/publisher-input.js';
import { configuredAgoraRtc } from '../src/agora-rtc.js';
import { createRtcMedia } from '../src/rtc-media.js';
import { loadPackagedRtcRuntime } from '../src/rtc-runtime.js';
import { launchOpeningReader, openingSourceIdentity } from '../src/opening-native.js';
import { readOpeningRecord } from '../src/opening-reader-frame.js';
import { startRtcProfile } from '../src/rtc-profile.js';

// Only synthetic test summaries go to the Actions log; the SDK log stays local.
let stage = 'loader';
process.on('uncaughtExceptionMonitor', error => {
  console.log('Synthetic qualification failed at', stage, error.code ?? error.name);
});
const bundle = '/opt/bili-rtc';
const manifest = JSON.parse(readFileSync(join(bundle, 'runtime.json')));
const artifacts = Object.fromEntries(Object.keys(manifest.files).map(name => [name, join(bundle, name)]));
const directory = await mkdtemp(join(tmpdir(), 'rtc-rates-'));
const env = { BILI_RTC_RUNTIME: 'owned', BILI_RTC_RUNTIME_SHA256: createHash('sha256')
  .update(readFileSync(join(bundle, 'runtime.json'))).digest('hex'),
  AGORA_APP_ID: '1'.repeat(32), AGORA_APP_CERTIFICATE: '2'.repeat(32) };
let onPrimed, witness;
const witnessInput = size => Buffer.from(JSON.stringify({ appId: '1'.repeat(32), token: 'offline-constructor-only',
  channel: 'offline-only', uid: '1', ...size }));
const runtime = await loadPackagedRtcRuntime(env, {
  spawnPublisher(executable, args, options) {
    const stdio = [...options.stdio];
    stdio[2] = 'pipe';
    const observe = witness;
    const child = observe ? withPublisherInput(join(directory, 'witness.input'), witnessInput(observe.size), fd => {
      stdio[7] = fd;
      return spawn('/proof/publisher-witness', args, { ...options, cwd: directory,
        env: { ...options.env, LD_LIBRARY_PATH: bundle }, stdio });
    }) : spawn(executable, args, { ...options, stdio });
    if (observe?.terminal) createInterface({ input: child.stdio[6] }).on('line', line => {
      const reply = JSON.parse(line);
      if (reply.event === 'playback-terminal') observe.terminal.resolve(reply);
      if (reply.event === 'controlled') observe.terminal.controlled?.(reply);
    });
    createInterface({ input: child.stderr }).on('line', line => {
      // The production executable emits this only after validating its grant
      // and decoding the protected video and audio at the requested position.
      if (!line.startsWith('{')) return;
      let row;
      try { row = JSON.parse(line); } catch { return; }
      if (row.kind === 'raw-source-primed') onPrimed?.();
      if (row.kind === 'pace-retained' || row.kind === 'pace-delayed') observe?.shifts?.push(row);
      if (!observe || row.kind !== 'real-local-sdk') return;
      if (['N', 'V'].includes(row.track)) {
        assert.equal(row.width, observe.size.width);
        assert.equal(row.height, observe.size.height);
        assert.equal(row.bytes, row.width * row.height * 3 / 2);
      }
      if (row.phase === 'hold') {
        if (row.track === 'N' && row.code === 1) observe.pictures.add(row.hash);
        if (row.track === 'A' && row.code === 0) observe.silence = true;
        if (observe.pictures.size === 2 && observe.silence) observe.ready.resolve();
      } else if (row.phase === 'source' && (row.track === 'V' && row.code === 1 ||
          row.track === 'A' && row.code === 0)) {
        observe.source.add(row.track);
        observe.onSource?.(row);
      }
    });
    return child;
  },
});
let pendingRenewal;
const media = createRtcMedia(configuredAgoraRtc(env, runtime), {
  schedule(callback, delay) {
    if (delay >= 3_600_000) {
      pendingRenewal = callback;
      return () => { if (pendingRenewal === callback) pendingRenewal = undefined; };
    }
    const timer = setTimeout(callback, delay);
    return () => clearTimeout(timer);
  },
});
async function preparePlayback(mediaPath, startPosition, expected, duration = 1) {
  const primed = Promise.withResolvers();
  onPrimed = primed.resolve;
  const publication = media.prepare({ roomId: randomUUID(), attempt: 1, revision: randomUUID(),
    source: { path: mediaPath, duration }, startPosition, isCurrent: () => true,
    onLoss: reason => primed.reject(reason) });
  // A reader rejection also reports loss before its preparation promise settles.
  primed.promise.catch(() => {});
  try {
    if (expected) {
      await assert.rejects(publication.prepared, expected);
    } else {
      await publication.prepared;
      await primed.promise;
    }
  } finally {
    onPrimed = undefined;
    await publication.retire();
  }
}
async function withReleasedWitness(mediaPath, duration, { roomId, startPosition = 0, park, onSource, verifiedTailIdentity, terminal, shifts }, check) {
  // An actual Room waits for both receivers. Here the existing witness observes
  // accepted warm and marked hold pictures plus silence before issuing Release.
  const { width, height } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'json', mediaPath])).streams[0];
  const observed = witness = { size: { width, height }, ready: Promise.withResolvers(), pictures: new Set(), source: new Set(), onSource, terminal, shifts };
  observed.ready.promise.catch(() => {});
  const publication = media.prepare({ roomId, attempt: startPosition ? 2 : 1, revision: randomUUID(), startPosition,
    source: { path: mediaPath, duration, verifiedTailIdentity }, isCurrent: () => true, onLoss: observed.ready.reject });
  let savePosition = false;
  let receipt;
  try {
    stage = 'witness preparation';
    await publication.prepared;
    stage = 'neutral hold';
    await observed.ready.promise;
    stage = 'witness opening';
    assert.equal(await publication.release(() => true, () => true), true, 'FD6 opening Release');
    await check(publication, observed);
    savePosition = park === true;
  } finally {
    witness = undefined;
    receipt = await publication.retire(savePosition);
    if (savePosition) {
      assert.equal(receipt.publication, publication.id);
      assert.ok(Number.isFinite(receipt.position) && receipt.position > 0 && receipt.position < duration);
    } else {
      assert.equal(receipt, true, 'FD6 retire at ' + stage);
    }
  }
  return { roomId, position: receipt.position };
}
async function checkControls(mediaPath, duration = 1, checkpoints) {
  const roomId = randomUUID();
  return withReleasedWitness(mediaPath, duration, { roomId, startPosition: checkpoints?.startPosition, park: checkpoints?.park }, async (publication, observed) => {
    // Observe actual SDK submissions on both sides of the seek. An early
    // terminal receipt ends the wait immediately and preserves the failure.
    async function watchThrough(pts) {
      const tracks = new Set();
      const reached = Promise.withResolvers();
      observed.onSource = row => {
        if (row.pts >= pts) tracks.add(row.track);
        if (tracks.size === 2) reached.resolve();
      };
      try {
        await Promise.race([reached.promise, publication.controls.completion.then(terminal => {
          throw new Error(`Terminal ${terminal?.outcome ?? 'lost'} before both tracks reached ${pts} µs`);
        })]);
      } finally {
        delete observed.onSource;
      }
    }
    if (checkpoints) await watchThrough(checkpoints.beforePauseUs);
    for (const [action, playing] of [['pause', false], ['seek', false], ['play', true]]) {
      const operation = { action, playing, roomId, publication: publication.id, position: checkpoints?.seekPosition ?? duration - 0.5 };
      stage = action;
      const result = await publication.controls.execute(operation, () => true);
      assert.equal(result.outcome, 'applied', action);
      assert.equal(result.playing, playing, action);
      if (duration > 1 && action === 'pause') {
        stage = 'native token renewal';
        assert.equal(typeof pendingRenewal, 'function');
        const renew = pendingRenewal;
        pendingRenewal = undefined;
        await renew();
        // The witness owns a real SDK object with synthetic connection callbacks.
        // Both SDK responses are distinguishable from transport loss or a timeout.
        assert.ok(publication.renewalFailed || pendingRenewal);
        console.log(duration, 's paused renewal:', publication.renewalFailed ?
          'SDK refused token on the offline connection; original grant retained' : 'SDK accepted replacement locally');
      }
      if (action === 'seek') {
        assert.equal(result.position, operation.position);
        publication.controls.acknowledgeSeek(operation);
      }
    }
    if (checkpoints) await watchThrough(checkpoints.afterSeekUs);
    if (checkpoints?.park) return;
    stage = 'terminal';
    const terminal = await publication.controls.completion;
    assert.equal(terminal.outcome, 'finished');
    assert.equal(terminal.seek.action, 'seek');
    assert.deepEqual(observed.source, new Set(['V', 'A']));
  });
}

async function checkResumedAudio(path, duration, saved) {
  const start = Math.round(saved.position * 48000);
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:a', '-af',
    `aresample=48000:osf=s16:ochl=mono,atrim=start_sample=${start}:end_sample=${start + 480}`, '-f', 's16le', '-']);
  assert.equal(pcm.length, 960);
  const first = new Map(), last = new Map();
  await withReleasedWitness(path, duration, { roomId: saved.roomId, startPosition: saved.position, onSource(row) {
    if (!first.has(row.track)) first.set(row.track, row);
    last.set(row.track, row);
  } }, async publication => {
    assert.equal((await publication.controls.completion).outcome, 'finished');
    assert.equal(first.get('A')?.sample, start);
    assert.equal(first.get('A').hash, createHash('sha256').update(pcm).digest('hex'));
    for (const track of ['A', 'V']) assert.ok(last.get(track).pts > first.get(track).pts);
  });
  console.log('Resume from acknowledged sample', start, 'matched sequential PCM and advanced both tracks through Finish');
}

async function checkProgressiveTail() {
  const fixture = makeTailMovie(directory, { short: true });
  let verified = false;
  const { output, duration } = await importTailMovie(directory, fixture, { runtime, onVerifiedAudioTail() { verified = true; } });
  assert.equal(verified, true);
  const verifiedTailIdentity = openingSourceIdentity(output);
  const finalPicture = execFileSync('ffmpeg', ['-v', 'error', '-i', fixture.movie, '-an', '-vf', 'select=eq(n\\,99)',
    '-fps_mode', 'passthrough', '-threads:v', '1', '-c:v', 'rawvideo', '-f', 'rawvideo', '-']);
  assert.equal(finalPicture.length, 700 * 480 * 3 / 2);
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const roomId = randomUUID();
  async function throughEOF(startPosition) {
    const terminal = Promise.withResolvers(), pictures = [];
    const firstSample = Math.round(startPosition * 48000);
    // The 44.1 kHz resampler can start with a different phase after indexed
    // preroll. Match the decoder entry for an independent PCM oracle (#147).
    const seek = startPosition > 2 ? ['-seek_timestamp', '1', '-ss', (startPosition - 2).toFixed(6), '-noaccurate_seek'] : [];
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-copyts', ...seek, '-i', fixture.movie, '-vn', '-af',
      'aresample=48000:osf=s16:ochl=mono,asettb=1/48000,atrim=start_pts=' + firstSample, '-f', 's16le', '-']);
    let sample = firstSample;
    let badPCM;
    const onSource = row => {
      if (row.track === 'V') pictures.push(row);
      else {
        const offset = (sample - firstSample) * 2;
        const block = Buffer.alloc(960);
        pcm.subarray(offset, offset + 960).copy(block);
        const hash = sha(block);
        if (row.sample !== sample || row.hash !== hash) badPCM ??= { expectedSample: sample, actualSample: row.sample };
        sample += 480;
      }
    };
    await withReleasedWitness(output, duration, { roomId, startPosition, verifiedTailIdentity, terminal, onSource },
      async publication => {
        const result = await publication.controls.completion;
        assert.equal(result?.outcome, 'finished');
        const receipt = await terminal.promise;
        assert.equal(receipt.pts / 1e6, result.position);
        assert.equal(receipt.audioBlocks * 480, sample - Math.round(startPosition * 48000));
        assert.equal(receipt.audioBlocks, Math.ceil(pcm.length / 960));
        const rem = pcm.subarray(Math.floor(pcm.length / 960) * 960);
        assert.deepEqual(receipt.pcmRemainder, { sample: sample - 480, samples: rem.length / 2, sha256: sha(rem) });
        assert.equal(pictures.length, startPosition ? 1 : 100);
        assert.equal(pictures.at(-1).pts, 3_960_000);
        assert.equal(pictures.at(-1).hash, sha(finalPicture));
        assert.equal(badPCM, undefined, JSON.stringify(badPCM));
        console.log('Progressive tail:', startPosition, 'to', firstSample + pcm.length / 2,
          'PCM samples including', rem.length / 2, 'in EOF receipt;', pictures.length, 'actual pictures');
      });
  }
  stage = 'progressive continuous end';
  await throughEOF(0);
  stage = 'one PCM sample before final picture EOF';
  await throughEOF((4 * 48000 - 1) / 48000);
  stage = 'progressive tail controls';
  const reached = Promise.withResolvers(), afterSeek = Promise.withResolvers();
  const saved = await withReleasedWitness(output, duration, { roomId, verifiedTailIdentity, startPosition: 3.8, park: true,
    onSource(row) {
      if (row.track === 'A' && row.pts >= 4_100_000) reached.resolve();
      // A submission can lead consumption by 180 ms. Keep the original
      // 4.9 s parking checkpoint even when the reserve is full.
      if (row.track === 'A' && row.pts >= 5_080_000) afterSeek.resolve();
    } }, async publication => {
    await Promise.race([reached.promise, publication.controls.completion.then(() => { throw Error('early EOF'); })]);
    for (const [action, position, outcome] of [['pause', 0, 'applied'], ['seek', 5.712, 'refused'], ['seek', 4.8, 'applied']]) {
      const op = { action, playing: false, roomId, publication: publication.id, position };
      const result = await publication.controls.execute(op, () => true);
      assert.equal(result.outcome, outcome, action + ' ' + position);
      if (action === 'seek' && outcome === 'applied') publication.controls.acknowledgeSeek(op);
    }
    const play = { action: 'play', playing: true, roomId, publication: publication.id };
    assert.equal((await publication.controls.execute(play, () => true)).outcome, 'applied');
    await Promise.race([afterSeek.promise, publication.controls.completion.then(() => { throw Error('early tail EOF'); })]);
  });
  assert.ok(saved.position >= 4.9 && saved.position < duration - 0.02);
  stage = 'progressive tail Resume';
  await throughEOF(saved.position);
}
// Derive expected SDK blocks independently from decoded source spans.
// Reading as PCM without async compensation leaves gaps out of the bytes.
function gapBlocks(path, start) {
  // The fixture's first encoded packet is AAC priming. Split by decoded
  // sample ordinal, before rate conversion, independently of reader metadata.
  const blocks = new Map();
  for (const [from, to, shift] of [[0, 1, 0], [1, 141, 3438], [141, 234, 6138], [234, 1000, 9238]]) {
    const pcm = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', path, '-vn', '-af',
      `atrim=start_sample=${from * 1024}:end_sample=${to * 1024},aresample=48000:osf=s16:ochl=mono`, '-f', 's16le', '-']);
    const at = Math.round((from * 1024 + shift) * 48000 / 44100);
    for (let sample = Math.max(at, Math.round(start * 48000)); sample < at + pcm.length / 2; sample += 480) {
      const block = Buffer.alloc(960);
      const index = (sample - at) * 2;
      pcm.copy(block, 0, index, index + 960);
      blocks.set(sample, createHash('sha256').update(block).digest('hex'));
    }
  }
  return blocks;
}

async function checkAudioGaps() {
  stage = 'short AAC intervals in the offline SDK witness';
  assert.equal(runtime.supportsAudioGaps, true);
  const dir = await mkdtemp(join(directory, 'intervals-'));
  const movie = join(dir, 'input.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', "color=blue:s=1280x720:r=25:d=7.04,drawbox=x=20:y=20:w=48:h=48:c=red:t=fill:enable='between(t,3.36,3.40)'",
    '-f', 'lavfi', '-i', 'sine=f=997:r=44100:d=6.82', '-c:v', 'libx264', '-threads:v', '1',
    '-preset', 'ultrafast', '-g', '25', '-bf', '0', '-c:a', 'aac', '-aac_pns', '0',
    '-bsf:a', 'setts=ts=PTS+3438*gte(N\\,2)+2700*gte(N\\,142)+3100*gte(N\\,235)', movie]);
  const { output, duration } = await importTailMovie(dir, { movie, sound: 7.04, listedMs: 7040 }, { runtime });
  const roomId = randomUUID();
  const first = gapBlocks(movie, 0);
  const gapPosition = 3.37;
  const resumed = gapBlocks(movie, gapPosition);
  const firstAfter = resumed.keys().next().value;
  assert.ok(firstAfter > gapPosition * 48000);
  const before = [], after = [], shifts = [];
  const inside = Promise.withResolvers(), nextAudio = Promise.withResolvers();
  const terminal = Promise.withResolvers();
  let continued;
  terminal.controlled = reply => { if (reply.op === 'resume') continued = reply; };
  const saved = await withReleasedWitness(output, duration, { roomId, park: true, terminal, onSource(row) {
    before.push(row);
    if (row.track === 'V' && row.pts >= 40_000) inside.resolve();
    if (row.track === 'A' && row.sample > 960) nextAudio.resolve(row);
  } },
    async publication => {
      const op = action => ({ action, playing: action === 'play', roomId, publication: publication.id, position: gapPosition });
      const until = signal => Promise.race([signal.promise, publication.controls.completion.then(() => {
        throw new Error('Playback ended before the first gap control');
      })]);
      await until(inside);
      const pause = await publication.controls.execute(op('pause'), () => true);
      assert.equal(pause.outcome, 'applied');
      assert.ok(pause.position >= 0.04 && pause.position < 4857 / 48000);
      const play = await publication.controls.execute(op('play'), () => true);
      assert.equal(play.outcome, 'applied');
      assert.equal(play.position, pause.position);
      const onset = await until(nextAudio);
      assert.equal(onset.sample, 4857);
      const remainingMs = onset.pts / 1000 - pause.position * 1000;
      assert.ok(Math.abs(onset.sdkTimestamp - Number(continued.atNs) / 1e6 - remainingMs) <= 1);
      assert.equal((await publication.controls.execute(op('pause'), () => true)).outcome, 'applied');
      const seek = op('seek');
      const result = await publication.controls.execute(seek, () => true);
      assert.equal(result.outcome, 'applied');
      assert.equal(result.position, gapPosition);
      publication.controls.acknowledgeSeek(seek);
    });
  assert.equal(saved.position, gapPosition);
  for (const row of before.filter(row => row.track === 'A')) assert.equal(row.hash, first.get(row.sample));
  await withReleasedWitness(output, duration, { roomId, startPosition: saved.position, shifts, onSource: row => after.push(row) },
    async publication => {
      assert.equal(publication.openingGapMs, (Math.round(firstAfter * 1e6 / 48000) - gapPosition * 1e6) / 1000);
      assert.equal((await publication.controls.completion).outcome, 'finished');
    });
  const audio = after.filter(row => row.track === 'A');
  assert.equal(audio[0].sample, firstAfter);
  assert.ok(after.some(row => row.track === 'V' && row.pts > gapPosition * 1e6 && row.pts < audio[0].pts));
  assert.deepEqual(audio.map(row => [row.sample, row.hash]), [...resumed]);
  const pictures = after.filter(row => row.track === 'V');
  assert.equal(pictures.at(-1).pts, 7_000_000);
  const marker = execFileSync('ffmpeg', ['-v', 'error', '-ss', '3.36', '-i', movie, '-frames:v', '1',
    '-threads:v', '1', '-pix_fmt', 'yuv420p', '-f', 'rawvideo', '-'], { maxBuffer: 2 * 1024 * 1024 });
  assert.equal(pictures[0].pts, 3_360_000);
  assert.equal(pictures[0].hash, createHash('sha256').update(marker).digest('hex'));
  // Account only for measured missed admissions or slow SDK returns.
  // Each shift must apply to every subsequent record on both tracks.
  const delays = new Map();
  for (const shift of shifts) {
    const row = after[shift.index - 1];
    assert.equal(row.track, shift.track);
    assert.equal(row.pts, shift.pts);
    const at = BigInt(shift.at), due = BigInt(shift.due);
    const returned = shift.kind === 'pace-delayed';
    assert.ok(at >= BigInt(shift.end) || (returned && (at - due >= 40_000_000n ||
      row.track === 'A' && BigInt(shift.admitted) - due > 2_000_000n)));
    if (returned) assert.ok(at >= BigInt(row.atNs));
    else assert.ok(at <= BigInt(row.atNs));
    const index = shift.index - (returned ? 0 : 1);
    // PCM already occupied its slot while the synchronous call was in flight.
    let moved = at - due;
    if (returned && row.track === 'A') {
      const admission = BigInt(shift.admitted);
      assert.ok(admission >= due && admission <= BigInt(row.atNs));
      const overrun = at - BigInt(shift.end);
      moved = admission - due > overrun ? admission - due : overrun;
    }
    delays.set(index, (delays.get(index) ?? 0n) + moved);
  }
  let held = 0n;
  for (const [index, row] of after.entries()) {
    if (index) held += delays.get(index) ?? 0n;
    const elapsed = Math.max(0, row.pts / 1000 - gapPosition * 1000) + Number(held) / 1e6;
    assert.ok(Math.abs(row.sdkTimestamp - pictures[0].sdkTimestamp - elapsed) <= 1, 'SDK deadline at ' + row.pts);
  }
  await checkControls(output, duration, { beforePauseUs: 3_500_000, seekPosition: 6, afterSeekUs: 6_750_000 });
  console.log('AAC intervals preserved across positioned Resume through the last partial block');
}

async function check(rate, secondPTS) {
  stage = 'profile ' + rate;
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
    await assert.rejects(prepare(records), { code: 'unsupported-source', reason: 'frame-rate', observed: { frameRate: rate } });
    console.log(rate, 'unsupported-source');
  } else {
    const opening = await prepare(records);
    const recovered = await prepare(records, { sample: 24000, pts: 500000 });
    assert.match(opening.id, /^[0-9a-f]{64}$/);
    assert.match(recovered.id, /^[0-9a-f]{64}$/);
    assert.notEqual(recovered.id, opening.id);
    await assert.rejects(prepare([]), error => error.code === undefined);
    await preparePlayback(mediaPath, 0);
    if (process.argv.includes('--require-playback-receipts')) {
      await preparePlayback(mediaPath, 0.5);
      await checkControls(mediaPath);
      console.log(rate, 'offline SDK witness accepted source audio/video, pause, seek, continue, Finish and Retire');
      console.log(rate, 'production publisher primed opening and positioned recovery through the App');
    }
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
  await check('25/1', 40000);
  await check('30/1', 33333);
  await check('30000/1001', 33367);
  await check('24/1', 41667);
  await check('24000/1001', 41708);
  for (const row of mediaCases) {
    stage = 'public import ' + row[0];
    const dir = await mkdtemp(join(directory, 'part-'));
    try {
      const began = performance.now();
      const { output } = await syntheticImport(dir, row, runtime.supports25Fps, runtime.nativeVideo);
      const imported = performance.now();
      await preparePlayback(output, 0);
      const primed = performance.now();
      if (process.argv.includes('--require-playback-receipts')) await checkControls(output);
      console.log(row.join(' '), 'import+geometry ms', Math.round(imported - began), 'production prime ms',
        Math.round(primed - imported), process.argv.includes('--require-playback-receipts') ?
          'SDK source A/V, pause/seek/play/Finish/Retire ms ' + Math.round(performance.now() - primed) : '');
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  if (process.argv.includes('--require-playback-receipts')) {
    assert.equal(runtime.nativeVideo, true, 'exact loaded bundle enables native video import');
    stage = '200314-byte Annex B opening';
    const large = largeOpeningMovie(directory);
    const bytes = readFileSync(large);
    const output = join(directory, 'large-ready.mp4');
    const downloads = [];
    const importer = createImporter({ runtime, fetch: async url => {
      if (url.pathname.endsWith('/view')) return Response.json({ code: 0, data: { pages: [{ page: 1, cid: 10, duration: 1 }] } });
      if (url.pathname.endsWith('/playurl')) {
        assert.equal(url.searchParams.get('fnval'), '1');
        return Response.json({ code: 0, data: { cid: 10, quality: 64, timelength: 1000,
          durl: [{ size: bytes.length, url: 'https://public.bilivideo.com/movie' }] } });
      }
      downloads.push(url.pathname);
      return new Response(bytes);
    } });
    const duration = await importer({ source: { bvid: 'BV1TDyazeEuY', part: 1 }, workDir: directory,
      output, update() {}, signal: new AbortController().signal });
    assert.deepEqual(downloads, ['/movie']);
    const packets = path => execFileSync('ffprobe', ['-v', 'error', '-show_packets', '-show_data_hash', 'sha256',
      '-show_entries', 'packet=stream_index,pts_time,dts_time,duration_time,data_hash', '-of', 'compact', path]);
    assert.ok(packets(output).equals(packets(large)));
    await preparePlayback(output, 0, undefined, duration);
    await checkControls(output, duration);
    console.log('200314-byte Annex B first packet: single progressive transfer, original A/V packets, 1280x720 production prime and offline SDK Release.');
    await checkProgressiveTail();
    await checkAudioGaps();
    stage = 'synthetic 720p timing-step fixture';
    const movie = makeSteppedMovie(directory);
    stage = 'cold anonymous progressive 720p';
    const steppedHD = await coldSteppedImport(directory, movie, runtime);
    stage = 'cold legacy import comparison';
    const legacySD = await coldSteppedImport(directory, movie, { supports25Fps: true });
    for (const [file, size] of [[steppedHD, '1280x720'], [legacySD, '852x480']]) {
      const fd = openSync(file.output, 'r');
      try {
        const times = execFileSync('/proof/publisher-witness', ['--measure-late-seek', size], { encoding: 'utf8',
          env: { PATH: '/usr/bin:/bin', LD_LIBRARY_PATH: bundle },
          stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', fd], timeout: 10000 });
        console.log('672 s indexed decoder staging', size, times.trim());
      } finally { closeSync(fd); }
    }
    await checkControls(legacySD.output, legacySD.duration, { startPosition: 251.75,
      beforePauseUs: 252_280_000, seekPosition: 672, afterSeekUs: 672_250_000 });
    const hashes = execFileSync('ffmpeg', ['-v', 'error', '-i', join(directory, 'pattern.mp4'), '-map', '0:v',
      '-c:v', 'rawvideo', '-threads:v', '1', '-pix_fmt', 'yuv420p', '-f', 'framehash', '-hash', 'sha256', '-'],
      { encoding: 'utf8' }).trim().split('\n').filter(row => !row.startsWith('#')).map(row => row.split(',').at(-1).trim());
    assert.equal(hashes.length, 30);
    for (const [position, index] of [[240.349, 7210], [240.35, 7211], [240.351, 7211], [685.55, 20567], [686.022, 20581]]) {
      const sample = Math.round(position * 48000);
      const fd = openSync(steppedHD.output, 'r');
      try {
        const report = execFileSync('/proof/publisher-witness', ['--inspect-stepped-picture', String(sample)], {
          encoding: 'utf8', cwd: directory, env: { PATH: '/usr/bin:/bin', LD_LIBRARY_PATH: bundle },
          stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', fd], timeout: 8000,
        }).trim();
        const sourcePTS = Math.round((index - (index >= 7211 ? 0.5 : 0)) * 16000 / 30);
        assert.equal(report, [Math.round(sourcePTS * 1e6 / 16000), hashes[index % 30], sample].join(' '));
      } finally { closeSync(fd); }
      stage = 'positioned 720p recovery ' + position;
      await preparePlayback(steppedHD.output, position, undefined, steppedHD.duration);
    }
    await checkControls(steppedHD.output, steppedHD.duration, { startPosition: 239.75,
      beforePauseUs: 240_600_000, seekPosition: 672, afterSeekUs: 685_850_000 });
    console.log('720p SDK video and PCM crossed the half-frame step, paused, sought late, continued, finished and retired.');
    const still = join(directory, 'one-second.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=852x480:r=30',
      '-t', '1', '-c:v', 'libx264', '-threads:v', '1', '-bf', '0', still]);
    function steppedSource(name, rate, duration, timestamp, codecOptions = []) {
      const path = join(directory, name);
      execFileSync('ffmpeg', ['-v', 'error', '-stream_loop', '-1', '-i', join(directory, '30-1.mp4'),
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=' + rate, '-t', String(duration), '-map', '0:v', '-map', '1:a',
        '-c:v', 'copy', '-c:a', 'aac', ...codecOptions, '-bsf:a', 'setts=ts=' + timestamp, path]);
      return path;
    }
    stage = '44.1 kHz packet timestamp steps';
    const stepped = steppedSource('stepped.mp4', 44100, 29.4, 'PTS+floor((N+249)/500)');
    // Staging two PCM blocks crosses the first timestamp step inside the
    // sealed executable, including a positioned opening exactly in the gap.
    await preparePlayback(stepped, 278623 / 48000, undefined, 29.4);
    await checkControls(stepped, 29.4, { beforePauseUs: 17_500_000, afterSeekUs: 29_150_000 });
    console.log('Stepped 44.1 kHz: SDK audio/video past 17.5 s, pause, seek to 28.9 s, continue past 29.15 s, Finish and Retire');
    stage = '48 kHz packet timestamp step';
    const stepped48 = steppedSource('stepped-48k.mp4', 48000, 4.002,
      'PTS+3*gte(N\\,2)+48*gte(N\\,100)', ['-aac_pns', '0']);
    await preparePlayback(stepped48, 99 * 1024 / 48000, undefined, 4.002);
    const saved = await checkControls(stepped48, 4.002, { beforePauseUs: 2_500_000, afterSeekUs: 3_600_000, park: true });
    stage = 'Resume from acknowledged position';
    await checkResumedAudio(stepped48, 4.002, saved);
    for (const duration of [1002, 2004]) {
      stage = 'long source ' + duration;
      const path = join(directory, 'long.mp4');
      execFileSync('ffmpeg', ['-v', 'error', '-stream_loop', '-1', '-i', still, '-f', 'lavfi',
        '-i', 'sine=frequency=440:sample_rate=48000', '-t', String(duration), '-map', '0:v', '-map', '1:a',
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '32k', '-threads:a', '1', path]);
      await checkControls(path, duration);
      console.log(duration, 's source: SDK audio/video, pause, seek to', duration - 0.5, 's, continue, Finish, Retire');
      await rm(path);
    }
  }
  stage = 'classify delayed AAC';
  const lateAudio = join(directory, 'late-audio.mp4');
  const original = join(directory, '30-1.mp4');
  execFileSync('/usr/bin/ffmpeg', ['-nostdin', '-v', 'error', '-i', original, '-itsoffset', '0.5',
    '-i', original, '-map', '0:v', '-map', '1:a', '-c', 'copy', lateAudio]);
  await preparePlayback(lateAudio, 0, { code: 'unsupported-source', reason: 'delayed-aac' });
  stage = 'classify unsupported geometry';
  const wrongGeometry = join(directory, 'source-geometry.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-i', original, '-vf', 'scale=1440:810,setsar=1',
    '-c:v', 'libx264', '-threads:v', '1', '-bf', '0', '-c:a', 'copy', wrongGeometry]);
  await preparePlayback(wrongGeometry, 0, { code: 'unsupported-source', reason: 'resolution',
    observed: { width: 1440, height: 810 } });
  stage = 'classify unreadable input';
  const unreadable = join(directory, 'invalid.mp4');
  await writeFile(unreadable, 'synthetic unreadable input');
  await preparePlayback(unreadable, 0, error => !error.code);
  console.log('Reader classified the AAC offset and unsupported geometry. Failed probe remains retryable.');
} finally {
  await runtime.close();
  await rm(directory, { recursive: true, force: true });
}
