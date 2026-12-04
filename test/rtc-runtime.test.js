import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { loadPackagedRtcRuntime } from '../src/rtc-runtime.js';
import { openingSourceIdentity } from '../src/opening-native.js';
import { startService } from '../src/server.js';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const sourceProfile = 'a'.repeat(64);
const domain = 'linux-boottime:00000000-0000-0000-0000-000000000001:time:[1]';
const signing = { AGORA_APP_ID: '1'.repeat(32), AGORA_APP_CERTIFICATE: '2'.repeat(32) };

async function bundle(t, changes = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'bili-rtc-bundle-'));
  t.after(async () => {
    await chmod(directory, 0o700);
    await rm(directory, { recursive: true, force: true });
  });
  const assets = {
    'profile.mjs': `
      import { readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      export function verifyRuntime({ artifacts, target }) {
        return artifacts.publisher.endsWith('/publisher') && target.abi === 'test-abi';
      }
      export function rawDisplayAspect() { return null; }
      export async function prepareProfile({ records, input }) {
        if (readFileSync(input.sourceFd, 'utf8') !== 'synthetic source' || !records[0]?.key) throw new Error('foreign profile');
        if (records[0]?.hold) {
          writeFileSync(join(input.inputDir, 'profile.pid'), String(process.pid));
          setInterval(() => {}, 1000);
          await new Promise(() => {});
        }
        return '${sourceProfile}';
      }`,
    reader: 'synthetic reader',
    publisher: 'synthetic publisher',
    'clock-binding.node': 'synthetic clock',
    'libvendor.so': 'synthetic library',
  };
  for (const [name, data] of Object.entries(assets)) {
    await writeFile(join(directory, name), data, { mode: ['reader', 'publisher'].includes(name) ? 0o555 : 0o444 });
  }
  const manifest = {
    version: 1, target: { platform: 'linux', arch: process.arch, abi: 'test-abi' },
    profile: { name: 'synthetic', videoCodec: 'h264', audioSampleRate: 48_000, width: 320, height: 180, maxDurationMs: 15_000 },
    files: Object.fromEntries(Object.entries(assets).map(([name, data]) => [name, digest(data)])),
    ...changes,
  };
  const bytes = JSON.stringify(manifest);
  await writeFile(join(directory, 'runtime.json'), bytes, { mode: 0o444 });
  await chmod(directory, 0o555);
  return { ...signing, BILI_RTC_RUNTIME: 'owned', BILI_RTC_BUNDLE_DIR: directory, BILI_RTC_RUNTIME_SHA256: digest(bytes) };
}

test('owned manifests select decoded input independently of the private fixture switch', async t => {
  const profile = { name: 'decoded-source', videoCodec: 'h264', audioSampleRate: 48_000,
    width: 852, height: 480, maxDurationMs: 15_000 };
  const options = { platform: 'linux', loadClock: () => ({ sample: () => ({ domain, ns: 0n }) }) };
  const prepare = { duration: 15, target: { pts: 1_000_000, sample: 48_000 } };
  const encoded = await loadPackagedRtcRuntime(await bundle(t, { profile }), options);
  t.after(() => encoded.close());
  assert.equal(encoded.acquirePublisher(prepare).rawOpening, false);
  assert.equal(encoded.acquirePublisher(prepare).roomPlaybackControls, false);

  const decoded = { ...profile, publisherInput: 'decoded-fd', initialRecordCount: 6 };
  const runtime = await loadPackagedRtcRuntime(await bundle(t, { profile: decoded }), options);
  t.after(() => runtime.close());
  const transport = runtime.acquirePublisher(prepare);
  assert.equal(transport.rawOpening, true);
  assert.equal(transport.rawRecovery, true);
  assert.equal(transport.initialRecordCount, 6);
  assert.equal(transport.roomPlaybackControls, false);
  const controllable = await loadPackagedRtcRuntime(
    await bundle(t, { profile: { ...decoded, roomPlaybackControls: true } }), options,
  );
  t.after(() => controllable.close());
  assert.equal(controllable.acquirePublisher(prepare).roomPlaybackControls, true);

  const fixture = { ...profile, name: 'raw-opening-arm64-trial', initialRecordCount: 6 };
  const fixtureEnv = await bundle(t, { profile: fixture });
  const privateRuntime = await loadPackagedRtcRuntime({ ...fixtureEnv, BILI_RAW_OPENING_TRIAL: '1' }, options);
  t.after(() => privateRuntime.close());
  assert.equal(privateRuntime.acquirePublisher(prepare).rawOpening, true);
  await assert.rejects(loadPackagedRtcRuntime(fixtureEnv, options), /does not match the approved bundle/);

  for (const invalid of [{ ...decoded, initialRecordCount: 4 }, { ...decoded, publisherInput: 'unknown' },
    { ...fixture, publisherInput: 'decoded-fd' }, { ...profile, roomPlaybackControls: true },
    { ...decoded, roomPlaybackControls: 'true' }]) {
    await assert.rejects(loadPackagedRtcRuntime(await bundle(t, { profile: invalid }), options),
      /does not match the approved bundle/);
  }
});

test('the CLI keeps the incumbent default and fails owned mode before boot without a bundle', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bili-rtc-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, DATA_DIR: dir, HOST_PASSWORD: 'synthetic-password-123',
    ...signing, BILI_RTC_RUNTIME: 'owned', BILI_RTC_BUNDLE_DIR: dir };
  const launch = (...args) => spawnSync(process.execPath, args, { env, encoding: 'utf8' });
  assert.equal(await loadPackagedRtcRuntime({ BILI_RTC_BUNDLE_DIR: '/missing' }), undefined);
  for (const args of [['src/server.js'], ['src/server.js', '--check-rtc-runtime']]) {
    const denied = launch(...args);
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /owned RTC runtime requires a pinned runtime manifest/);
    assert(!denied.stdout.includes('房主入口已启动'));
  }
  const wrongRelease = launch('src/server.js', '--check-rtc-runtime', 'a'.repeat(40));
  assert.equal(wrongRelease.status, 1);
  assert.match(wrongRelease.stderr, /different release SHA/);
  const incumbent = launch('--input-type=module', '-e', `
    delete process.env.BILI_RTC_RUNTIME;
    const { startService } = await import('./src/server.js');
    const app = await startService({ env: { ...process.env, PORT: '0', RELEASE_SHA: 'a'.repeat(40) } });
    try {
      const response = await fetch(app.localOrigin + '/api/release');
      if (JSON.stringify(await response.json()) !== JSON.stringify({ sha: 'a'.repeat(40) })) process.exitCode = 1;
    } finally { await app.close(); }
  `);
  assert.equal(incumbent.status, 0, incumbent.stderr);
});

test('the pinned bundle binds one approved source profile to the exact native grant and FD 7', async t => {
  const source = await mkdtemp(join(tmpdir(), 'bili-rtc-source-'));
  t.after(() => rm(source, { recursive: true, force: true }));
  const mediaPath = join(source, 'source');
  await writeFile(mediaPath, 'synthetic source');
  const env = await bundle(t);
  let current = true;
  const launches = [];
  const runtime = await loadPackagedRtcRuntime(env, {
    platform: 'linux',
    loadClock(path) {
      assert(path.endsWith('/clock-binding.node'));
      return { sample: () => ({ domain, ns: 10_000_000n }) };
    },
    spawnPublisher(...args) { launches.push(args); },
  });
  t.after(() => runtime.close());
  assert.equal(runtime.clockNow(), 10);
  const dataDir = await mkdtemp(join(tmpdir(), 'bili-rtc-owned-app-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const app = await startService({ env: { ...env, DATA_DIR: dataDir, PORT: '0',
    HOST_PASSWORD: 'synthetic-password-123', RELEASE_SHA: 'a'.repeat(40) }, rtcRuntime: runtime });
  try {
    const response = await fetch(app.localOrigin + '/api/release');
    assert.deepEqual(await response.json(), { sha: 'a'.repeat(40), delivery: 'rtc' });
  } finally {
    await app.close();
  }
  const authority = { scope: { roomId: 'room', attempt: 1 }, duration: 15, generation: 3, isCurrent: () => current };
  assert.throws(() => runtime.acquirePublisher({ ...authority, duration: 15.001 }), /approved RTC duration/);
  assert.throws(() => runtime.acquirePublisher({ ...authority, target: { pts: 15_000_000 } }), /approved RTC duration/);
  const ready = () => runtime.acquirePublisher(authority);
  const input = { ...authority.scope, sourceIdentity: openingSourceIdentity(mediaPath), inputDir: source, mediaPath,
    signal: new AbortController().signal };
  const startup = { id: 'profile:synthetic', generation: 3, domain, profile: { id: sourceProfile, startupId: 'profile:synthetic' } };
  const request = { ...input, generation: 3, startup };
  const rejected = ready();
  await assert.rejects(rejected.prepareProfile(input, []), /Unsupported or stopped/);
  assert.throws(() => rejected.launchPublisher(request, null, { fd: 51 }), /No exact prepared/);
  const foreign = ready();
  await foreign.prepareProfile(input, [{ key: true }]);
  assert.throws(() => foreign.launchPublisher({ ...request, attempt: 2 }, null, { fd: 51 }), /No exact prepared/);
  const approved = ready();
  assert.equal(await approved.prepareProfile(input, [{ key: true }]), sourceProfile);
  await assert.rejects(approved.prepareProfile(input, [{ key: true }]), /profile authority/);
  approved.launchPublisher(request, null, { fd: 51, env: signing });
  assert.throws(() => approved.launchPublisher(request, null, { fd: 51 }), /No exact prepared/);
  const pending = ready();
  await pending.prepareProfile(input, [{ key: true }]);
  current = false;
  assert.throws(() => pending.launchPublisher(request, null, { fd: 51 }), /No exact prepared/);
  assert.equal(launches.length, 1);
  const [binary, args, options] = launches[0];
  assert.notEqual(binary, join(env.BILI_RTC_BUNDLE_DIR, 'publisher'));
  assert.equal(await readFile(binary, 'utf8'), 'synthetic publisher');
  assert.equal(approved.readerLibraryDirectory, options.cwd);
  assert.equal(options.env.LD_LIBRARY_PATH, options.cwd);
  assert.equal(await readFile(approved.readerExecutable, 'utf8'), 'synthetic reader');
  assert.equal(await readFile(join(options.cwd, 'libvendor.so'), 'utf8'), 'synthetic library');
  assert.deepEqual(args, ['3', '--linux-boottime', '--native-local', '--control-fd6']);
  assert.deepEqual(options.stdio, ['pipe', 'ignore', 'ignore', 'pipe', 'pipe', 'pipe', 'pipe', 51, 'pipe']);
  assert.deepEqual(JSON.parse(options.env.BILI_NATIVE_STARTUP), startup);
  assert.equal(options.env.AGORA_APP_CERTIFICATE, undefined);
});

test('aborting a packaged profile kills its descriptor-owning process before custody can close', async t => {
  const env = await bundle(t);
  const runtime = await loadPackagedRtcRuntime(env, {
    platform: 'linux', loadClock: () => ({ sample: () => ({ domain, ns: 10_000_000n }) }),
  });
  t.after(() => runtime.close());
  const source = await mkdtemp(join(tmpdir(), 'bili-rtc-held-profile-'));
  const mediaPath = join(source, 'source');
  const controller = new AbortController();
  const scope = { roomId: 'room', attempt: 1 };
  const owned = runtime.acquirePublisher({ scope, duration: 5, generation: 1, isCurrent: () => !controller.signal.aborted });
  t.after(async () => {
    controller.abort();
    await owned.closeProfile();
    await rm(source, { recursive: true, force: true });
  });
  await writeFile(mediaPath, 'synthetic source');
  const qualification = owned.prepareProfile({ ...scope, inputDir: source, mediaPath,
    sourceIdentity: openingSourceIdentity(mediaPath), signal: controller.signal }, [{ key: true, hold: true }]);
  const observed = assert.rejects(qualification, /Unsupported or stopped/);
  const stop = AbortSignal.timeout(2500);
  let pid;
  while (!pid) {
    stop.throwIfAborted();
    pid = await readFile(join(source, 'profile.pid'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!pid) await setTimeout(10, undefined, { signal: stop });
  }
  controller.abort();
  assert.equal(await owned.closeProfile(), true);
  await observed;
  assert.throws(() => process.kill(Number(pid), 0), { code: 'ESRCH' });
});

test('the packaged runtime and detached owner require the same stable clock samples', async t => {
  const env = await bundle(t);
  const failed = /runtime is unavailable or does not match/;
  for (const readings of [
    [{ domain: 'linux-boottime:synthetic', ns: 0n }],
    [{ domain, ns: -1n }],
    [{ domain, ns: 10n ** 30n }],
    [{ domain, ns: 0n }, { domain: domain.replace('[1]', '[2]'), ns: 1n }],
  ]) {
    let i = 0;
    await assert.rejects(loadPackagedRtcRuntime(env, { platform: 'linux',
      loadClock: () => ({ sample: () => readings[Math.min(i++, readings.length - 1)] }),
    }), failed);
  }
});

test('manifest, ABI, codec-profile and file verification fail without loading provider code', async t => {
  const env = await bundle(t);
  const options = { platform: 'linux', loadClock: () => assert.fail('unverified artifact loaded') };
  const denied = /runtime is unavailable or does not match/;
  await assert.rejects(loadPackagedRtcRuntime({ ...env, BILI_RTC_RUNTIME_SHA256: '0'.repeat(64) }, options), denied);
  await assert.rejects(loadPackagedRtcRuntime(env, { ...options, arch: 'wrong-architecture' }), denied);
  const unsupported = await bundle(t, { profile: { maxDurationMs: 900_000 } });
  await assert.rejects(loadPackagedRtcRuntime(unsupported, options), denied);
  const file = join(env.BILI_RTC_BUNDLE_DIR, 'libvendor.so');
  const original = await readFile(file);
  await chmod(file, 0o644);
  await assert.rejects(loadPackagedRtcRuntime(env, options), denied);
  await writeFile(file, Buffer.concat([original, Buffer.from(' changed')]));
  await chmod(file, 0o444);
  await assert.rejects(loadPackagedRtcRuntime(env, options), denied);
});
