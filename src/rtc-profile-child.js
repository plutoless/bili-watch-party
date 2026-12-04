import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

// The retained decoded bundle uses the same generic refusal for source and
// runtime failures. Classify a source mismatch only on positive probe evidence.
function incompatibleDecodedSource(artifacts, profile) {
  if (profile.name !== 'decoded-source-arm64' || profile.publisherInput !== 'decoded-fd' ||
      !artifacts['raw-profile.json']) return false;
  try {
    const contract = JSON.parse(readFileSync(artifacts['raw-profile.json'], 'utf8'));
    if (contract.version !== 1 || contract.name !== profile.name ||
        typeof contract.sourceFrameRate !== 'string' || !Array.isArray(contract.sampleAspects)) return false;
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
  const { module, input, records, artifacts, profile, duration } = workerData;
  const { prepareProfile } = await import(pathToFileURL(module).href);
  const packets = records?.map(record => record.payload
    ? { ...record, payload: Buffer.from(record.payload) } : record);
  try {
    const id = await prepareProfile({ input: { ...input, sourceFd: 4 }, records: packets, artifacts, profile, duration });
    parentPort.postMessage(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) ? id : null);
  } catch (error) {
    const unsupported = error?.code === 'unsupported-source' || incompatibleDecodedSource(artifacts, profile);
    parentPort.postMessage(unsupported ? 'unsupported-source' : null);
  }
}
