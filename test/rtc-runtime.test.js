import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { loadPackagedRtcRuntime } from '../src/rtc-runtime.js';
import { startService } from '../src/server.js';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const sourceProfile = 'a'.repeat(64);
const domain = 'linux-boottime:synthetic';
const signing = { AGORA_APP_ID: '1'.repeat(32), AGORA_APP_CERTIFICATE: '2'.repeat(32) };

async function bundle(t, changes = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'bili-rtc-bundle-'));
  t.after(async () => {
    await chmod(directory, 0o700);
    await rm(directory, { recursive: true, force: true });
  });
  const assets = {
    'profile.mjs': `
      export function verifyRuntime({ artifacts, target }) {
        return artifacts.publisher.endsWith('/publisher') && target.abi === 'test-abi';
      }
      export async function prepareProfile({ records, input }) {
        if (input.sourceIdentity !== 'owned' || !records[0]?.key) throw new Error('foreign profile');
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
  const input = { ...authority.scope, sourceIdentity: 'owned', inputDir: '/private', mediaPath: '/media' };
  const startup = { id: 'profile:synthetic', generation: 3, domain, profile: { id: sourceProfile, startupId: 'profile:synthetic' } };
  const request = { ...input, generation: 3, startup };
  const rejected = ready();
  await assert.rejects(rejected.prepareProfile(input, []), /foreign profile/);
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
  assert.equal(binary, join(env.BILI_RTC_BUNDLE_DIR, 'publisher'));
  assert.deepEqual(args, ['3', '--linux-boottime', '--native-local', '--control-fd6']);
  assert.deepEqual(options.stdio, ['pipe', 'ignore', 'ignore', 'pipe', 'pipe', 'pipe', 'pipe', 51, 'pipe']);
  assert.deepEqual(JSON.parse(options.env.BILI_NATIVE_STARTUP), startup);
  assert.equal(options.env.AGORA_APP_CERTIFICATE, undefined);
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
