import { pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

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
  const id = await prepareProfile({ input: { ...input, sourceFd: 4 }, records: packets, artifacts, profile, duration });
  parentPort.postMessage(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) ? id : null);
}
