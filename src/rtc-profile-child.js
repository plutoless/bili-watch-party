import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { inspectOpeningAudio } from './rtc-opening-audio.js';

function decodedSourceContract(artifacts, profile) {
  if (profile.name !== 'decoded-source-arm64' || profile.publisherInput !== 'decoded-fd' ||
      !artifacts['raw-profile.json']) return;
  try {
    const contract = JSON.parse(readFileSync(artifacts['raw-profile.json'], 'utf8'));
    if (contract.version === 1 && contract.name === profile.name &&
        typeof contract.sourceFrameRate === 'string' && Array.isArray(contract.sampleAspects)) return contract;
  } catch {
    return;
  }
}

// The retained decoded bundle uses the same generic refusal for source and
// runtime failures. Classify a source mismatch only on positive probe evidence.
function incompatibleDecodedSource(artifacts, profile) {
  const contract = decodedSourceContract(artifacts, profile);
  if (!contract) return false;
  try {
    const probe = spawnSync('/usr/bin/ffprobe', ['-v', 'error', '-protocol_whitelist', 'file',
      '-f', 'mov', '-enable_drefs', '0', '-show_streams', '-of', 'json', '/proc/self/fd/3'], {
      stdio: ['ignore', 'pipe', 'pipe', 4], encoding: 'utf8', maxBuffer: 65_536,
    });
    if (probe.status !== 0 || probe.stderr) return false;
    const { streams } = JSON.parse(probe.stdout);
    const [video] = streams.filter(stream => stream.codec_type === 'video');
    if (!video) return false;
    return video.width !== profile.width || video.height !== profile.height ||
      video.pix_fmt !== 'yuv420p' || video.r_frame_rate !== contract.sourceFrameRate ||
      !contract.sampleAspects.includes(video.sample_aspect_ratio ?? '1:1');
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
  const { prepareProfile } = await import(pathToFileURL(module).href);
  const source = { ...input, sourceFd: 4 };
  const packets = records?.map(record => record.payload
    ? { ...record, payload: Buffer.from(record.payload) } : record);
  async function result() {
    let id;
    try {
      id = await prepareProfile({ input: source, records: packets, artifacts, profile, duration });
    } catch (error) {
      const unsupported = error?.code === 'unsupported-source' || incompatibleDecodedSource(artifacts, profile);
      return unsupported ? 'unsupported-source' : null;
    }
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return null;
    if (!decodedSourceContract(artifacts, profile)) return id;
    const audio = inspectOpeningAudio(source, audioDecoder);
    if (audio === 'overlap') return 'unsupported-source';
    return audio === 'continuous' ? id : null;
  }
  parentPort.postMessage(await result());
}
