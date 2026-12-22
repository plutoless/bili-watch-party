import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { coverUrl as safeCover } from '../cover.js';
import { ImportError } from '../importer.js';

export function macDownload(data) {
  if (
    !data ||
    !['audio', 'video', 'movie'].includes(data.kind) ||
    !Number.isSafeInteger(data.receivedBytes) ||
    data.receivedBytes < 0
  )
    return;
  const { kind, receivedBytes, totalBytes, bytesPerSecond } = data;
  return {
    mac: true,
    kind,
    receivedBytes,
    totalBytes: Number.isSafeInteger(totalBytes) && totalBytes >= receivedBytes ? totalBytes : undefined,
    bytesPerSecond: Number.isSafeInteger(bytesPerSecond) && bytesPerSecond >= 0 ? bytesPerSecond : undefined,
  };
}

// The Room authority retains only a generation and a description of the movie.
// A request may wait for a new session. Its previous reply can never complete it.
export function remoteImporter(current) {
  const pending = new Map();
  async function request(action, data, signal, update = () => {}) {
    for (;;) {
      signal.throwIfAborted();
      const peer = current();
      if (!peer) {
        update({ status: 'queued' });
        while (!current()) await delay(500, undefined, { signal });
        continue;
      }
      const id = randomUUID();
      pending.set(id, update);
      const cancel = () => {
        peer.wire.cancel(id, 'film');
        void peer.wire.call(id, 'cancel-film').catch(() => {});
      };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const reply = await peer.wire.call(id, 'film', { action, ...data }, 0);
        signal.throwIfAborted();
        if (peer !== current()) continue;
        if (reply.error === 'needs-480p') throw Object.assign(new Error('Needs downgrade'), { code: reply.error });
        if (reply.error) throw new ImportError(reply.error);
        return reply.result;
      } catch (error) {
        signal.throwIfAborted();
        if (peer === current()) throw error;
      } finally {
        signal.removeEventListener('abort', cancel);
        pending.delete(id);
      }
    }
  }
  return {
    macDirect: true,
    request,
    offline: () => !current(),
    progress(id, data) {
      const update = pending.get(id);
      if (!update) return;
      const { status, processingPercent, download, title, partTitle, coverUrl } = data;
      if (status === 'preparing') update({ status, processingPercent });
      else if (status === 'downloading') {
        const meter = macDownload(download);
        update({ status, readDownload: meter && (() => meter) });
      } else if (typeof title === 'string') update({ title, partTitle, coverUrl: safeCover(coverUrl) });
    },
    canRepairTiming: (file, signal) => request('can-repair', { file }, signal),
    diagnoseInterruption: (file, signal, position) => request('diagnose', { file, position }, signal),
  };
}
