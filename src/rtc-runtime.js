import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, lstat, readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { credentialLifetimeMs } from './agora-rtc.js';
import { openingWindowMs } from './rtc-opening.js';

const require = createRequire(import.meta.url);
const hash = /^[0-9a-f]{64}$/;
const bundleDirectory = '/opt/bili-rtc';
const manifestName = 'runtime.json';
const required = ['profile.mjs', 'clock-binding.node', 'reader', 'publisher'];
const immutable = stat => (stat.mode & 0o222) === 0;

async function digest(path) {
  const result = createHash('sha256');
  for await (const data of createReadStream(path)) result.update(data);
  return result.digest('hex');
}

// The operator supplies an approved, immutable artifact set for the deployed ABI.
// This runs before signing configuration is used or any room can acquire authority.
export async function loadPackagedRtcRuntime(env, {
  platform = process.platform, arch = process.arch, loadClock = path => require(path), spawnPublisher = spawn,
} = {}) {
  if (env.BILI_RTC_RUNTIME === undefined) return;
  if (env.BILI_RTC_RUNTIME !== 'owned' || !hash.test(env.BILI_RTC_RUNTIME_SHA256 ?? '')) {
    throw new Error('An owned RTC runtime requires a pinned runtime manifest');
  }
  const directory = env.BILI_RTC_BUNDLE_DIR ?? bundleDirectory;
  try {
    if (!isAbsolute(directory)) throw new Error();
    const root = await lstat(directory);
    if (!root.isDirectory() || !immutable(root)) throw new Error();
    const file = join(directory, manifestName);
    const stat = await lstat(file);
    if (!stat.isFile() || !immutable(stat) || stat.size > 16_384) throw new Error();
    const bytes = await readFile(file);
    if (createHash('sha256').update(bytes).digest('hex') !== env.BILI_RTC_RUNTIME_SHA256) throw new Error();
    const { version, target, files, profile } = JSON.parse(bytes);
    if (version !== 1 || platform !== 'linux' || target?.platform !== platform || target.arch !== arch ||
        typeof target.abi !== 'string' || !/^[\w.-]{1,120}$/.test(target.abi) ||
        !files || Array.isArray(files) ||
        !required.every(name => Object.hasOwn(files, name)) ||
        !profile || typeof profile.name !== 'string' || !/^[\w.-]{1,80}$/.test(profile.name) ||
        profile.videoCodec !== 'h264' || profile.audioSampleRate !== 48_000 ||
        ![profile.width, profile.height, profile.maxDurationMs].every(n => Number.isSafeInteger(n) && n > 0) ||
        profile.maxDurationMs > credentialLifetimeMs - openingWindowMs - 1000) throw new Error();
    const entries = await readdir(directory);
    const names = Object.keys(files);
    if (entries.length !== names.length + 1 || entries.some(name => name !== manifestName && !Object.hasOwn(files, name))) {
      throw new Error();
    }
    const artifacts = Object.create(null);
    for (const [name, expected] of Object.entries(files)) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/.test(name) || name === manifestName || !hash.test(expected)) {
        throw new Error();
      }
      const path = join(directory, name);
      const artifact = await lstat(path);
      if (!artifact.isFile() || !immutable(artifact) || await digest(path) !== expected) throw new Error();
      artifacts[name] = path;
    }
    await access(artifacts.reader, constants.X_OK);
    await access(artifacts.publisher, constants.X_OK);
    Object.freeze(artifacts);
    Object.freeze(profile);
    Object.freeze(target);
    const { sample } = loadClock(artifacts['clock-binding.node']);
    const first = sample();
    if (!first?.domain?.startsWith('linux-boottime:') || typeof first.ns !== 'bigint' || first.ns < 0n) {
      throw new Error();
    }
    const clockNow = () => Number(sample().ns / 1_000_000n);
    if (!Number.isSafeInteger(clockNow())) throw new Error();
    const { verifyRuntime, prepareProfile } = await import(pathToFileURL(artifacts['profile.mjs']).href);
    if (typeof prepareProfile !== 'function' || typeof verifyRuntime !== 'function' ||
        await verifyRuntime({ artifacts, profile, target }) !== true) throw new Error();

    return {
      clockNow,
      acquirePublisher({ scope, duration, target: recovery, generation, isCurrent }) {
        if (!Number.isFinite(duration) || duration <= 0 || Math.ceil(duration * 1000) > profile.maxDurationMs ||
            recovery && recovery.pts >= duration * 1_000_000) {
          throw new Error('Source is outside the approved RTC duration');
        }
        let prepared, profileRequested = false;
        return {
          sample, publisherVideo: { width: profile.width, height: profile.height }, readerExecutable: artifacts.reader,
          async prepareProfile(input, records) {
            if (profileRequested || input.roomId !== scope.roomId || input.attempt !== scope.attempt || !isCurrent()) {
              throw new Error('RTC profile authority expired');
            }
            profileRequested = true;
            const id = await prepareProfile({ input, records, artifacts, profile, duration });
            if (typeof id !== 'string' || !hash.test(id) || !isCurrent()) throw new Error('Unsupported RTC source profile');
            prepared = { id, inputDir: input.inputDir, mediaPath: input.mediaPath };
            return id;
          },
          launchPublisher(request, _cursor, { fd }) {
            const exact = prepared;
            prepared = undefined;
            if (!exact || !isCurrent() || request.roomId !== scope.roomId || request.attempt !== scope.attempt ||
                request.generation !== generation || request.inputDir !== exact.inputDir ||
                request.mediaPath !== exact.mediaPath || request.startup?.generation !== generation ||
                request.startup?.profile?.id !== exact.id || request.startup.profile.startupId !== request.startup.id ||
                request.startup.domain !== first.domain) {
              throw new Error('No exact prepared RTC publisher profile');
            }
            return spawnPublisher(artifacts.publisher, [String(generation), '--linux-boottime', '--native-local', '--control-fd6'], {
              cwd: directory,
              env: { LD_LIBRARY_PATH: directory, BILI_NATIVE_STARTUP: JSON.stringify(request.startup), BILI_SAME_TRACK_NEUTRAL: '1' },
              stdio: ['pipe', 'ignore', 'ignore', 'pipe', 'pipe', 'pipe', 'pipe', fd, 'pipe'],
            });
          },
        };
      },
    };
  } catch {
    // Private deployment paths and native diagnostics stay off the public service output.
    throw new Error('Owned RTC runtime is unavailable or does not match the approved bundle');
  }
}
