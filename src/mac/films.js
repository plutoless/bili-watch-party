import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { openingSourceIdentity } from '../opening-native.js';
import { ImportError } from '../importer.js';

const validId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

async function fingerprint(path, signal) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path, { signal })) {
    hash.update(chunk);
    size += chunk.length;
  }
  if (!size) throw new ImportError('processing');
  return { size, digest: hash.digest('hex') };
}

export async function openFilms(root, importer) {
  const scratch = join(root, 'work');
  await mkdir(root, { recursive: true, mode: 0o700 });
  await rm(scratch, { recursive: true, force: true });
  await mkdir(scratch, { mode: 0o700 });
  const pins = new Map();
  function pathFor(id) {
    if (!validId.test(id)) throw new ImportError('invalid');
    return join(root, id + '.mp4');
  }

  async function stage({ reference, source, size, digest, signal, progress }) {
    const id = reference.sourceId;
    const path = pathFor(id);
    pins.set(id, (pins.get(id) ?? 0) + 1);
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      if (pins.get(id) === 1) pins.delete(id);
      else pins.set(id, pins.get(id) - 1);
    }
    try {
      let identity = openingSourceIdentity(path);
      if (!identity && source && !existsSync(path)) {
        // A Room created before cutover must retain its exact original timeline.
        await processFilm({ action: 'import', source, restore: { id, size, digest } }, signal, (data) => {
          if (data.status) progress?.(data);
        });
        identity = openingSourceIdentity(path);
      }
      if (!identity) throw new ImportError('processing');
      const actual = await fingerprint(path, signal);
      if (actual.size !== size || actual.digest !== digest || identity !== openingSourceIdentity(path))
        throw new ImportError('processing');
      return { path, identity, close };
    } catch (error) {
      close();
      throw error;
    }
  }

  async function processFilm({ action, source, file, position, plan, cachedSD, restore }, signal, report) {
    let held,
      workDir,
      timer,
      metadata,
      checkedAt,
      verifiedAudioTail = false;
    const update = ({ readDownload, ...data }) => {
      clearInterval(timer);
      if (!data.status) metadata = data;
      const send = () => report({ ...data, download: readDownload?.() });
      send();
      if (readDownload) timer = setInterval(send, 1000);
    };
    try {
      if (action !== 'import') {
        try {
          held = await stage({
            ...file,
            source: action === 'verify' ? undefined : file.source,
            progress: report,
            signal,
          });
        } catch (error) {
          signal.throwIfAborted();
          if (action === 'verify') return false;
          throw error;
        }
        if (action === 'verify') return true;
        if (action === 'can-repair') return await importer.canRepairTiming(held.path, signal);
        if (action === 'diagnose') return await importer.diagnoseInterruption(held.path, signal, position);
        if (action !== 'repair') throw new ImportError('invalid');
      }
      workDir = await mkdtemp(join(scratch, 'film-'));
      const output = join(workDir, 'ready.mp4');
      let duration;
      if (held) {
        duration = plan
          ? await importer.repairPlayback(held.path, output, file.duration, signal, update, plan)
          : await importer.repairTiming(held.path, output, file.duration, signal, update, () => !signal.aborted);
      } else {
        if (!/^BV[0-9A-Za-z]{10}$/.test(source.bvid) || !Number.isSafeInteger(source.part) || source.part < 1)
          throw new ImportError('invalid');
        update({ status: 'downloading' });
        duration = await importer({
          source: { bvid: source.bvid, part: source.part },
          workDir,
          output,
          signal,
          update,
          cachedSD,
          onVerifiedAudioTail() {
            verifiedAudioTail = true;
          },
          onSDOnly(at) {
            checkedAt = at;
          },
        });
        if (duration == null && cachedSD) return { checkedAt };
      }
      update({ status: 'preparing' });
      const proof = await fingerprint(output, signal);
      const quality = await importer.inspectDimensions?.(output, signal);
      if (restore && (restore.size !== proof.size || restore.digest !== proof.digest))
        throw new ImportError('processing');
      const id = restore?.id ?? randomUUID();
      await chmod(output, 0o600);
      signal.throwIfAborted();
      await rename(output, pathFor(id));
      const { title, partTitle, coverUrl } = metadata ?? {};
      return { id, duration, ...proof, ...quality, verifiedAudioTail, title, partTitle, coverUrl, checkedAt };
    } finally {
      clearInterval(timer);
      held?.close();
      if (workDir) await rm(workDir, { recursive: true, force: true });
    }
  }

  function session(call) {
    const tasks = new Map();
    async function handle(id, op, data) {
      if (op === 'cancel-film') return tasks.get(id)?.abort();
      if (op !== 'film' || tasks.has(id)) throw new Error('Invalid film request');
      const stop = new AbortController();
      tasks.set(id, stop);
      try {
        const result = await processFilm({ ...data, restore: undefined }, stop.signal, (progress) => {
          void call(id, 'film-progress', progress).catch(() => stop.abort());
        });
        return { result };
      } catch (error) {
        return { error: error instanceof ImportError || error.code === 'needs-480p' ? error.code : 'processing' };
      } finally {
        tasks.delete(id);
      }
    }
    return {
      handle,
      close() {
        for (const task of tasks.values()) task.abort();
      },
    };
  }

  // Only the Room authority knows the last viewing end, pending imports and saved progress.
  async function sweep(discard) {
    for (const name of await readdir(root)) {
      const id = name.slice(0, -4);
      if (!name.endsWith('.mp4') || !validId.test(id) || pins.has(id)) continue;
      const decision = await discard(id);
      if (pins.has(id)) continue;
      const path = pathFor(id);
      if (decision === true || (decision === 'unknown' && Date.now() - (await stat(path)).mtimeMs >= 7 * 86400000))
        await rm(path, { force: true });
    }
  }
  return { stage, session, sweep };
}
