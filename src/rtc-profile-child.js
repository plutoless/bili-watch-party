import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { openingWindowMs } from './opening-clock.js';
import { openingDescriptorIdentity, openingSourceIdentity } from './opening-native.js';
import { inspectOpeningAudio } from './rtc-opening-audio.js';

import { delayedAacStart, knownProperty, videoMismatch } from './decoded-video.js';

function decodedSourceContract(artifacts, profile) {
  if (!['decoded-source-arm64', 'decoded-source-x64'].includes(profile.name) || profile.publisherInput !== 'decoded-fd' ||
      !artifacts['raw-profile.json']) return;
  try {
    const contract = JSON.parse(readFileSync(artifacts['raw-profile.json'], 'utf8'));
    const rates = contract.sourceFrameRates ?? [contract.sourceFrameRate];
    if (contract.version === 1 && contract.name === profile.name && Array.isArray(contract.sampleAspects) &&
        contract.sampleAspects.length && Array.isArray(rates) && rates.length &&
        rates.every(rate => /^[1-9]\d*\/[1-9]\d*$/.test(rate))) return { rates, sampleAspects: contract.sampleAspects, nativeVideo: contract.nativeVideo === true };
  } catch {
    return;
  }
}

// The retained decoded bundle uses the same generic refusal for source and
// runtime failures. Classify a source mismatch only on positive probe evidence.
function incompatibleDecodedSource(artifacts, profile, source) {
  const contract = decodedSourceContract(artifacts, profile);
  if (!contract) return false;
  try {
    const sameSource = () => source.sourceIdentity && openingDescriptorIdentity(source.sourceFd) === source.sourceIdentity &&
      openingSourceIdentity(source.mediaPath) === source.sourceIdentity;
    if (!sameSource()) return false;
    const linux = process.platform === 'linux';
    const probe = spawnSync(linux ? '/usr/bin/ffprobe' : 'ffprobe', ['-v', 'error', '-protocol_whitelist', 'file',
      '-f', 'mov', '-enable_drefs', '0', '-show_streams', '-of', 'json', linux ? '/proc/self/fd/3' : '/dev/fd/3'], {
      stdio: ['ignore', 'pipe', 'pipe', source.sourceFd], timeout: openingWindowMs, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 65_536,
    });
    if (probe.error || probe.status !== 0 || probe.stderr || !sameSource()) return false;
    const { streams } = JSON.parse(probe.stdout);
    const videos = streams.filter(stream => stream.codec_type === 'video');
    const audio = streams.filter(stream => stream.codec_type === 'audio');
    const mismatch = (reason, observed) => ({ code: 'unsupported-source', reason, observed });
    if (videos.length !== 1 || audio.length !== 1) return mismatch('missing-tracks');
    const [video] = videos;
    if (knownProperty(audio[0].codec_name) && audio[0].codec_name !== 'aac') return mismatch('codec');
    const videoFailure = videoMismatch(video, { ...profile, ...contract });
    if (videoFailure) return videoFailure;
    if (streams.length === 2 && delayedAacStart(video, audio[0])) return mismatch('delayed-aac');
    if ([video, ...audio].some(stream => Number.isSafeInteger(stream.start_pts) && stream.start_pts !== 0)) {
      return mismatch('timing');
    }

  } catch {
    return false;
  }
}

if (isMainThread) {
  // The detached subprocess is the group leader. Only this live leader
  // signals its own group, even if the profile execution has already exited.
  process.on('SIGTERM', () => {});
  let worker, stopping = false;
  function drain(id) {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.kill(0, 'SIGKILL'), 50);
    if (process.connected) process.send(id ?? null, () => {});
    process.kill(0, 'SIGTERM');
  }
  process.once('disconnect', () => drain());
  process.on('message', data => {
    if (!data) return drain();
    if (worker || stopping) return;
    try {
      worker = new Worker(new URL(import.meta.url), { workerData: data });
      worker.once('message', drain);
      worker.once('error', () => drain());
      worker.once('exit', () => drain());
    } catch {
      drain();
    }
  });
} else {
  const { module, input, records, artifacts, profile, duration, audioDecoder = '/usr/bin/ffmpeg' } = workerData;
  const source = { ...input, sourceFd: 4 };
  const packets = records?.map(record => record.payload
    ? { ...record, payload: Buffer.from(record.payload) } : record);
  async function result() {
    if (workerData.classifyOnly) return incompatibleDecodedSource(artifacts, profile, source) || null;
    const { prepareProfile } = await import(pathToFileURL(module).href);
    let id;
    try {
      id = await prepareProfile({ input: source, records: packets, artifacts, profile, duration });
    } catch (error) {
      return incompatibleDecodedSource(artifacts, profile, source) ||
        (error?.code === 'unsupported-source' ? 'unsupported-source' : null);
    }
    if ((profile.name === 'decoded-source-x64' || profile.name === 'decoded-source-arm64' && profile.renewableAccess) && decodedSourceContract(artifacts, profile)?.nativeVideo &&
        id && /^[a-f0-9]{64}$/.test(id.id)) return id;
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return null;
    // Retain the ARM64 opening-audio qualification for previously sealed bundles.
    if (profile.name !== 'decoded-source-arm64' || !decodedSourceContract(artifacts, profile)) return id;
    const audio = inspectOpeningAudio(source, audioDecoder);
    if (audio === 'overlap') return 'unsupported-source';
    return audio === 'continuous' ? id : null;
  }
  parentPort.postMessage(await result());
}
