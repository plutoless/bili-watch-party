import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadPackagedRtcRuntime, macManifest } from '../rtc-runtime.js';
import { connection } from './wire.js';
import { workerSession } from './session.js';
import { openFilms } from './films.js';
import { createImporter } from '../importer.js';
import { nativeJob } from './native.js';

async function run(runtime, root) {
  const url = URL.parse(process.env.MAC_PUBLISHER_URL);
  const key = process.env.MAC_PUBLISHER_KEY;
  delete process.env.MAC_PUBLISHER_KEY;
  if (
    url?.protocol !== 'wss:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/api/mac-publisher' ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(key)
  ) {
    throw new Error('Invalid publisher configuration');
  }
  const films = await openFilms('/var/lib/bwp-mac', createImporter({ runtime, env: { PATH: process.env.PATH } }));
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
      stage: films.stage,
      prepare: (job) => nativeJob(runtime, root, job),
    });
    const imports = films.session((...args) => wire.call(...args));
    const wire = connection(send, (id, op, data) =>
      (op === 'film' || op === 'cancel-film' ? imports : worker).handle(id, op, data),
    );
    let cleaning, timer;
    function sweep() {
      if (cleaning) return;
      cleaning = films
        .sweep((id) => wire.call(id, 'discard'))
        .catch(() => {
          if (ws.readyState === WebSocket.OPEN) console.warn('Local film cleanup deferred');
        })
        .finally(() => {
          cleaning = undefined;
        });
    }
    let accepted = false;
    const timeout = setTimeout(() => ws.close(), 10000);
    ws.onclose = () => closed.resolve();
    ws.onerror = () => closed.resolve();
    ws.onopen = () => send({ key, runtime: macManifest, direct: true });
    ws.onmessage = (event) => {
      try {
        if (typeof event.data !== 'string' || event.data.length > 16384) return ws.close();
        const message = JSON.parse(event.data);
        if (!accepted) {
          if (message?.accepted !== true) return ws.close();
          clearTimeout(timeout);
          accepted = true;
          sweep();
          timer = setInterval(sweep, 60000);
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
    clearInterval(timer);
    wire.close();
    imports.close();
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
