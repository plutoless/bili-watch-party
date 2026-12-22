import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { access, chmod, lstat, mkdtemp, open, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { credentialLifetimeMs } from './agora-rtc.js';
import { verifiedOpeningClock } from './opening-clock.js';
import { openingWindowMs } from './opening-clock.js';
import { defaultOpeningRecords, legacyOpeningVideoBytes, maxOpeningVideoBytes, validOpeningRecordCount } from './opening-reader-frame.js';
import { startRtcProfile } from './rtc-profile.js';
import { openingDescriptorIdentity, openingSourceIdentity } from './opening-native.js';

const require = createRequire(import.meta.url);
const hash = /^[0-9a-f]{64}$/;
const bundleDirectory = '/opt/bili-rtc';
const manifestName = 'runtime.json';
const nativeVideoManifest = 'a2100950f9f0b365332581d31ed6518a9df853316b7896043a0052da285cb451';
const fifoPlaybackManifest = '15a75d47fe1529a11a4add7049f44c83fd5147a9a5419d2ba2431d87a19047f0';
const dualPlaybackManifest = '72bcf746c69fd5772595ff5839c475b6c9d593b91ef98c019bf49a7a7b5f681c';
const reserveManifest = '396e1a2ebdd6a8b75596d3e9994cccf8bd5e3dae661ce3d88e5d7068749c60bd';
const continuityManifest = 'a44bb0ffa6c6032b47f2babb61ba10d25e6cfeffec4f73786c83e15d8fcb7173';
const stallManifest = '619701bcbb834c1e5e15cae192ef64f8694930a03bff1cbd9c0cbc2ed7f8ed34';
const audioGapManifest = '9dba7af04b646b951b42f1e24c2f4481336deac00bac9ff2acc77392c5191857';
export const macManifest = '6a31087806df5f758626402937e9edeb2fa8ca0e28b01399605618d0e2fff39b';
const audioGapManifests = new Set([macManifest, fifoPlaybackManifest, dualPlaybackManifest, reserveManifest, continuityManifest, stallManifest, audioGapManifest]);
const verifiedTailManifests = new Set([
  ...audioGapManifests,
  'c6dd4e4d82a1a60157f8c7931c8d99612436fd4f49dbb2551541ae13ab7fadd3',
  '745e2d6483385a91a0341fcb5c70de8ce618ac3e445ddf50f7c6bc66fcd283d3',
  'a9d6b160a14dc8214d24782a9c2aa79a19174486d40713b0a041d145f415c38c',
  '828943266e0710e6c7b443da1a86f7ec26fe23f6d232c76522d04e1ee6b9968a',
  '2efb910037ef73b7e964bb6e34a3ce4afbfbef54abe798b5cfff93dd57d66d01',
]);
const largeOpeningManifest = '8caf10ff59d5653e18ac449add7973cca2317c23e188d08b9f54c85884004117';
const direct25FpsManifests = new Set([
  nativeVideoManifest, largeOpeningManifest, ...verifiedTailManifests,
  'eaf9223068a1cfd387626412acae617a745d1ac773fe406faee02088850bfe6b',
  '3a2b44311d6e8f9980ff657e515845c6fe39872a4687a55a65580c10c6081e8f',
  '6f99d118a862f4119d81cb204db9aa24774b981fbe54e8f40cd79cbbe78d75a0',
  'd9282909c84734a1de1a6b67535a17eae36a2e788054002daab649eeec765f17',
]);
// These exact manifests pin publishers qualified for FD6 control and terminal receipts.
const playbackReceiptManifests = new Set([
  'c3b5eaac194d59927799a6a71d871d47d1b57fdd90d0be577560cb01ea4f28c2',
  'cc20551bb9ae38de6b446fe6a44ff875f447cb0031c653c468e9e6bdb25c434a',
  '97bb51f83e7ae520f3868075a474f5325480eecdbd23fe3a10cdae73fc0c3c3b',
  '5fbf4e31ac6d9e57511ba8daf7bedd327a8f9631b531bd7ba91acd2dc4322437',
  'b424c6850e3367483b3c2915d5d5c3a115a1b20ccdb2e63a851e387990a23975',
  '212318366773d69ff4fd33baaeaa49450f639d5c7f6b5958c30e335c72d18cab',
  ...direct25FpsManifests,
]);
const required = ['profile.mjs', 'clock-binding.node', 'reader', 'publisher'];
const immutable = stat => (stat.mode & 0o222) === 0;

async function digest(path) {
  const result = createHash('sha256');
  for await (const data of createReadStream(path)) result.update(data);
  return result.digest('hex');
}

async function openApproved(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !immutable(stat)) throw new Error();
    return { file, stat };
  } catch (error) {
    await file.close();
    throw error;
  }
}

// The operator supplies an approved, immutable artifact set for the deployed ABI.
// This runs before signing configuration is used or any room can acquire authority.
export async function loadPackagedRtcRuntime(env, {
  platform = process.platform, arch = process.arch, loadClock = path => require(path), spawnPublisher = spawn, serviceStartup = false,
} = {}) {
  if (env.BILI_RTC_RUNTIME === undefined) return;
  if (env.BILI_RTC_RUNTIME !== 'owned' || !hash.test(env.BILI_RTC_RUNTIME_SHA256 ?? '')) {
    throw new Error('An owned RTC runtime requires a pinned runtime manifest');
  }
  const directory = env.BILI_RTC_BUNDLE_DIR ?? bundleDirectory;
  let snapshot, closing;
  function close() {
    return closing ??= (async () => {
      if (!snapshot) return;
      await chmod(snapshot, 0o700);
      await rm(snapshot, { recursive: true, force: true });
      snapshot = undefined;
    })();
  }
  try {
    if (!isAbsolute(directory)) throw new Error();
    const root = await lstat(directory);
    if (!root.isDirectory() || !immutable(root)) throw new Error();
    const manifest = await openApproved(join(directory, manifestName));
    let bytes;
    try {
      const buffer = Buffer.alloc(16_385);
      const { bytesRead } = await manifest.file.read(buffer);
      if (bytesRead > 16_384 || bytesRead !== manifest.stat.size) throw new Error();
      bytes = buffer.subarray(0, bytesRead);
    } finally {
      await manifest.file.close();
    }
    const manifestDigest = createHash('sha256').update(bytes).digest('hex');
    if (manifestDigest !== env.BILI_RTC_RUNTIME_SHA256) throw new Error();
    const { version, target, files, profile } = JSON.parse(bytes);
    const mac = manifestDigest === macManifest && arch === 'arm64' && profile?.name === 'decoded-source-arm64';
    const renewable = profile?.renewableAccess === true && (mac || profile.name === 'decoded-source-x64') &&
      profile.publisherInput === 'decoded-fd' && profile.roomPlaybackControls === true && profile.maxDurationMs === undefined;
    if (version !== 1 || platform !== 'linux' || target?.platform !== platform || target.arch !== arch ||
        typeof target.abi !== 'string' || !/^[\w.-]{1,120}$/.test(target.abi) ||
        !files || Array.isArray(files) ||
        !required.every(name => Object.hasOwn(files, name)) ||
        !profile || typeof profile.name !== 'string' || !/^[\w.-]{1,80}$/.test(profile.name) ||
        profile.videoCodec !== 'h264' || profile.audioSampleRate !== 48_000 ||
        ![profile.width, profile.height].every(n => Number.isSafeInteger(n) && n > 0) ||
        (!renewable && (!Number.isSafeInteger(profile.maxDurationMs) || profile.maxDurationMs <= 0 ||
          profile.maxDurationMs > credentialLifetimeMs - openingWindowMs - 1000))) throw new Error();
    const initialRecordCount = profile.initialRecordCount === undefined ? defaultOpeningRecords : profile.initialRecordCount;
    if (!validOpeningRecordCount(initialRecordCount)) throw new Error();
    const extendedOpening = initialRecordCount !== defaultOpeningRecords;
    const rawFixture = profile.name === 'raw-opening-arm64-trial';
    const decodedInput = profile.publisherInput === 'decoded-fd';
    if (profile.publisherInput !== undefined && !decodedInput ||
        rawFixture && (decodedInput || env.BILI_RAW_OPENING_TRIAL !== '1') ||
        profile.roomPlaybackControls !== undefined && (!decodedInput || profile.roomPlaybackControls !== true)) throw new Error();
    const rawOpening = decodedInput || rawFixture;
    if (rawOpening && !extendedOpening) throw new Error();
    const entries = await readdir(directory);
    const names = Object.keys(files);
    if (entries.length !== names.length + 1 || entries.some(name => name !== manifestName && !Object.hasOwn(files, name))) {
      throw new Error();
    }
    // Hash the copies we will actually load, including dependencies. A host-side
    // directory rotation can affect a future boot, never the current instance.
    snapshot = await mkdtemp(join(tmpdir(), 'bili-rtc-runtime-'));
    const artifacts = Object.create(null);
    for (const [name, expected] of Object.entries(files)) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/.test(name) || name === manifestName || !hash.test(expected)) {
        throw new Error();
      }
      const path = join(snapshot, name);
      const { file, stat } = await openApproved(join(directory, name));
      try {
        await pipeline(file.createReadStream({ autoClose: false }), createWriteStream(path, { flags: 'wx', mode: 0o600 }));
      } finally {
        await file.close();
      }
      if (await digest(path) !== expected) throw new Error();
      await chmod(path, stat.mode & 0o500);
      artifacts[name] = path;
    }
    await access(artifacts.reader, constants.X_OK);
    await access(artifacts.publisher, constants.X_OK);
    await chmod(snapshot, 0o500);
    Object.freeze(artifacts);
    Object.freeze(profile);
    Object.freeze(target);
    const { sample, clockNow, domain } = verifiedOpeningClock(loadClock(artifacts['clock-binding.node']).sample);
    const { verifyRuntime, prepareProfile, rawDisplayAspect } = await import(pathToFileURL(artifacts['profile.mjs']).href);
    if (typeof prepareProfile !== 'function' || typeof verifyRuntime !== 'function' ||
        rawOpening && typeof rawDisplayAspect !== 'function') throw new Error();
    const probe = () => verifyRuntime({ artifacts, profile, target });
    let verified;
    try {
      verified = await probe();
    } catch (error) {
      if (!serviceStartup) throw error;
      // A cold subprocess can hit the approved profile's deadline. Re-run the same
      // probe against the same verified snapshot before opening any listener.
      // The pinned profile's known refusal is safe to report verbatim. Other exceptions
      // may carry private paths, commands or stderr; retain only the bounded category.
      const reason = error?.message === 'Unapproved raw opening runtime or descriptor'
        ? error.message : 'native profile exception';
      console.warn(`RTC service startup: ${reason}. Retrying the verified profile check once.`);
      verified = await probe();
    }
    if (verified !== true) throw new Error();

    const playbackReceipts = playbackReceiptManifests.has(manifestDigest);
    const supportsAudioTail = verifiedTailManifests.has(manifestDigest);
    const largeOpening = supportsAudioTail || manifestDigest === largeOpeningManifest;
    const supportsDuration = seconds => Number.isFinite(seconds) && seconds > 0 &&
      (renewable || Math.ceil(seconds * 1000) <= profile.maxDurationMs);
    return {
      clockNow, close, supportsDuration, nativeVideo: largeOpening || manifestDigest === nativeVideoManifest,
      openingVideoLimit: largeOpening ? maxOpeningVideoBytes : legacyOpeningVideoBytes,
      supportsAudioTail, supportsAudioGaps: audioGapManifests.has(manifestDigest),
      supports25Fps: direct25FpsManifests.has(manifestDigest),
      acquirePublisher({ scope, duration, generation, isCurrent }) {
        if (closing) throw new Error('Owned RTC runtime is closing');
        if (!supportsDuration(duration)) {
          throw Object.assign(new Error('Source is outside the approved RTC duration'), { code: 'unsupported-source' });
        }
        let prepared, profileJob, attachedAspect;
        const defaultVideo = { width: profile.width, height: profile.height };
        return {
          sample, initialRecordCount, rawOpening, playbackReceipts, renewableAccess: renewable, positionedOpening: playbackReceipts && decodedInput,
          get publisherVideo() { return prepared?.video ?? defaultVideo; }, readerExecutable: artifacts.reader,
          readerLibraryDirectory: snapshot,
          async classifyReaderFailure(input) {
            if (closing || profileJob || !mac && profile.name !== 'decoded-source-x64' || !isCurrent()) return;
            try {
              profileJob = startRtcProfile({ input, artifacts, profile, classifyOnly: true });
              await profileJob.result;
            } catch (error) {
              if (error.code === 'unsupported-source' && isCurrent()) throw error;
            }
          },
          async prepareProfile(input, records) {
            if (closing || profileJob || input.roomId !== scope.roomId || input.attempt !== scope.attempt ||
                !isCurrent()) {
              throw new Error('RTC profile authority expired');
            }
            if (extendedOpening && records.length !== initialRecordCount) {
              throw new Error('Prepared RTC records do not match the approved profile');
            }
            profileJob = startRtcProfile({ input, records, artifacts, profile, duration });
            const result = await profileJob.result;
            const geometry = typeof result === 'object' && result;
            const id = geometry ? geometry.id : result;
            if (typeof id !== 'string' || !hash.test(id) || !isCurrent()) throw new Error('Unsupported RTC source profile');
            const displayAspect = geometry ? geometry.displayAspect : rawOpening ? rawDisplayAspect(id, artifacts, profile, input.sourceIdentity, input.target) : null;
            if (displayAspect === undefined) throw new Error('Missing verified raw display geometry');
            prepared = { id, video: geometry || defaultVideo, inputDir: input.inputDir, mediaPath: input.mediaPath,
              sourceIdentity: input.sourceIdentity, records, displayAspect, target: input.target };
            return id;
          },
          displayAspect: () => attachedAspect,
          closeProfile: () => profileJob?.close() ?? true,
          launchPublisher(request, cursor, { fd }, sourceFd) {
            const exact = prepared;
            prepared = undefined;
            if (closing || !exact || !isCurrent() ||
                rawOpening && (!Number.isInteger(sourceFd) ||
                  openingDescriptorIdentity(sourceFd) !== exact.sourceIdentity ||
                  openingSourceIdentity(exact.mediaPath) !== exact.sourceIdentity) ||
                extendedOpening && (cursor?.records !== exact.records || cursor.records.length !== initialRecordCount) || request.roomId !== scope.roomId || request.attempt !== scope.attempt ||
                request.generation !== generation || request.inputDir !== exact.inputDir ||
                request.mediaPath !== exact.mediaPath || request.startup?.generation !== generation ||
                request.startup?.profile?.id !== exact.id || request.startup.profile.startupId !== request.startup.id ||
                request.startup.domain !== domain) {
              throw new Error('No exact prepared RTC publisher profile');
            }
            attachedAspect = exact.displayAspect;
            return spawnPublisher(artifacts.publisher, [String(generation), '--linux-boottime', '--native-local', '--control-fd6'], {
              cwd: snapshot,
              env: {
                LD_LIBRARY_PATH: snapshot, BILI_NATIVE_STARTUP: JSON.stringify(request.startup), BILI_SAME_TRACK_NEUTRAL: '1',
                ...(mac && { BILI_MAC_LEASE: '1' }),
                ...(renewable && { BILI_RENEW_FD: '10' }),
                ...(exact.video.endPTS && { BILI_RAW_VIDEO_END: String(exact.video.endPTS) }),
                ...(exact.video.displayEndPTS && { BILI_RAW_DISPLAY_END: String(exact.video.displayEndPTS) }),
                ...(exact.target && { BILI_RAW_RECOVERY: JSON.stringify(exact.target) }),
              },
              stdio: ['pipe', 'ignore', 'ignore', 'pipe', 'pipe', 'pipe', 'pipe', fd, 'pipe',
                ...(rawOpening ? [sourceFd] : []), ...(renewable ? ['pipe'] : []), ...(mac ? ['pipe'] : [])],
            });
          },
        };
      },
    };
  } catch {
    await close().catch(() => {});
    // Private deployment paths and native diagnostics stay off the public service output.
    throw new Error('Owned RTC runtime is unavailable or does not match the approved bundle');
  }
}
