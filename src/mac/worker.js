import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadPackagedRtcRuntime, macManifest } from '../rtc-runtime.js';
import { connection } from './wire.js';
import { workerSession } from './session.js';
import { stageMovie } from './stage.js';
import { nativeJob } from './native.js';

async function run(runtime, root) {
  const url = URL.parse(process.env.MAC_PUBLISHER_URL);
  const origin = process.env.MAC_STORAGE_ORIGIN;
  const key = process.env.MAC_PUBLISHER_KEY;
  delete process.env.MAC_PUBLISHER_KEY;
  if (
    url?.protocol !== 'wss:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/api/mac-publisher' ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(key) ||
    URL.parse(origin)?.protocol !== 'https:' ||
    URL.parse(origin).origin !== origin
  ) {
    throw new Error('Invalid publisher configuration');
  }
  const receipts = new Map(),
    draining = new Set();
  let stopping = false,
    socket;
  const stop = () => {
    stopping = true;
    socket?.close();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  while (!stopping) {
    const ws = (socket = new WebSocket(url));
    const closed = Promise.withResolvers();
    const send = (message) => ws.send(JSON.stringify(message));
    const worker = workerSession({
      receipts,
      clock: runtime.clockNow,
      call: (...args) => wire.call(...args),
      stage: (input) => stageMovie({ ...input, root, origin }),
      prepare: (job) => nativeJob(runtime, root, job),
    });
    const wire = connection(send, worker.handle);
    let accepted = false;
    const timeout = setTimeout(() => ws.close(), 10000);
    ws.onclose = () => closed.resolve();
    ws.onerror = () => closed.resolve();
    ws.onopen = () => send({ key, runtime: macManifest });
    ws.onmessage = (event) => {
      try {
        if (typeof event.data !== 'string' || event.data.length > 16384) return ws.close();
        const message = JSON.parse(event.data);
        if (!accepted) {
          if (message?.accepted !== true) return ws.close();
          clearTimeout(timeout);
          accepted = true;
          console.log('Mac publisher connected', macManifest);
          return;
        }
        void wire.receive(message).catch(() => ws.close());
      } catch {
        ws.close();
      }
    };
    await closed.promise;
    clearTimeout(timeout);
    ws.close();
    wire.close();
    const cleanup = worker.close();
    draining.add(cleanup);
    void cleanup.finally(() => draining.delete(cleanup));
    if (!stopping) await delay(2000);
  }
  await Promise.allSettled(draining);
}

const runtime = await loadPackagedRtcRuntime({ BILI_RTC_RUNTIME: 'owned', BILI_RTC_RUNTIME_SHA256: macManifest });
const root = await mkdtemp(join(tmpdir(), 'publisher-'));
try {
  if (process.argv[2] === '--check') console.log('Verified ARM64 runtime', macManifest);
  else await run(runtime, root);
} finally {
  await runtime.close();
  await rm(root, { recursive: true, force: true });
}
