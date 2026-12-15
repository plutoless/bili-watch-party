import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { openingDescriptorIdentity, openingSourceIdentity } from './opening-native.js';
import { inspectOpeningAudio } from './rtc-opening-audio.js';

function decodedSourceContract(artifacts, profile) {
  if (!['decoded-source-arm64', 'decoded-source-x64'].includes(profile.name) || profile.publisherInput !== 'decoded-fd' ||
      !artifacts['raw-profile.json']) return;
  try {
    const contract = JSON.parse(readFileSync(artifacts['raw-profile.json'], 'utf8'));
    const rates = contract.sourceFrameRates ?? [contract.sourceFrameRate];
    if (contract.version === 1 && contract.name === profile.name && Array.isArray(contract.sampleAspects) &&
        contract.sampleAspects.length && Array.isArray(rates) && rates.length &&
        rates.every(rate => /^[1-9]\d*\/[1-9]\d*$/.test(rate))) return { rates, sampleAspects: contract.sampleAspects };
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
    const probe = spawnSync('/usr/bin/ffprobe', ['-v', 'error', '-protocol_whitelist', 'file',
      '-f', 'mov', '-enable_drefs', '0', '-show_streams', '-of', 'json', '/proc/self/fd/3'], {
      stdio: ['ignore', 'pipe', 'pipe', source.sourceFd], timeout: 1000, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 65_536,
    });
    if (probe.error || probe.status !== 0 || probe.stderr || !sameSource()) return false;
    const { streams } = JSON.parse(probe.stdout);
    const videos = streams.filter(stream => stream.codec_type === 'video');
    const audio = streams.filter(stream => stream.codec_type === 'audio');
    if (videos.length > 1 || audio.length > 1) return true;
    const [video] = videos;
    if (!video) return false;
    // ffprobe may omit unknown metadata or emit sentinel values. Only a
    // measured property outside the sealed profile establishes incompatibility.
    const known = value => typeof value === 'string' && !['', 'unknown', 'N/A', 'none'].includes(value);
    return known(video.codec_name) && video.codec_name !== profile.videoCodec ||
      audio.some(stream => known(stream.codec_name) && stream.codec_name !== 'aac') ||
      video.width > 0 && video.width !== profile.width || video.height > 0 && video.height !== profile.height ||
      known(video.pix_fmt) && video.pix_fmt !== 'yuv420p' ||
      /^[1-9]\d*\/[1-9]\d*$/.test(video.r_frame_rate) && !contract.rates.includes(video.r_frame_rate) ||
      /^[1-9]\d*:[1-9]\d*$/.test(video.sample_aspect_ratio) && !contract.sampleAspects.includes(video.sample_aspect_ratio) ||
      video.side_data_list?.some(side => side.side_data_type === 'Display Matrix') ||
      [video, ...audio].some(stream => Number.isSafeInteger(stream.start_pts) && stream.start_pts !== 0);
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
    if (workerData.classifyOnly) return incompatibleDecodedSource(artifacts, profile, source) ? 'unsupported-source' : null;
    const { prepareProfile } = await import(pathToFileURL(module).href);
    let id;
    try {
      id = await prepareProfile({ input: source, records: packets, artifacts, profile, duration });
    } catch (error) {
      const unsupported = error?.code === 'unsupported-source' || incompatibleDecodedSource(artifacts, profile, source);
      return unsupported ? 'unsupported-source' : null;
    }
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return null;
    // Retain the ARM64 opening-audio qualification for previously sealed bundles.
    if (profile.name !== 'decoded-source-arm64' || !decodedSourceContract(artifacts, profile)) return id;
    const audio = inspectOpeningAudio(source, audioDecoder);
    if (audio === 'overlap') return 'unsupported-source';
    return audio === 'continuous' ? id : null;
  }
  parentPort.postMessage(await result());
}
