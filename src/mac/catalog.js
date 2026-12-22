import { ImportError } from '../importer.js';
import { coverUrl } from '../cover.js';

const week = 7 * 86400000;
const destination = 'mac-local-v1';

function describe(entry) {
  if (!entry?.digest || !entry.size || entry.deleting) return;
  return {
    reference: { sourceId: entry.id },
    size: entry.size,
    digest: entry.digest,
    duration: entry.duration,
    verifiedAudioTail: Boolean(entry.verifiedAudioTail),
    ...(!entry.repairRoomId && { source: { bvid: entry.bvid, part: entry.part } }),
  };
}

// Share the existing Room references, repair journal, readers and viewing-end
// timestamps. No filename, media credential or movie crosses this boundary.
export function openMacCatalog(db, remote, cache, now) {
  const lookup = db.prepare('SELECT sourceId FROM room_sources WHERE roomId=?');
  const record = db.prepare(`INSERT INTO private_sources
    (id,bvid,part,title,partTitle,coverUrl,duration,size,digest,firstVerifiedAt,destination,
     width,height,shortEdge,verified_audio_tail,repairRoomId) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const inFlight = new Map();
  const retained = (entry) => (entry.latestEnd ?? entry.firstVerifiedAt) + week > now() || cache.inUse(entry);
  remote.discard = (id) => {
    const entry = cache.entry(id);
    if (!entry) return 'unknown';
    if (entry.destination !== destination)
      return !cache.inUse(entry) && (entry.latestEnd ?? entry.firstVerifiedAt ?? 0) + week <= now();
    return !retained(entry) && cache.discardUnused(entry);
  };
  function install(room, result, repair = false) {
    const { id, size, digest, duration, width, height, verifiedAudioTail } = result;
    if (
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      !/^[a-f0-9]{64}$/.test(digest) ||
      !Number.isFinite(duration) ||
      duration <= 0
    )
      throw new ImportError('processing');
    const { title, partTitle } = repair ? room : result;
    record.run(
      id,
      room.bvid,
      room.part,
      title ?? null,
      partTitle ?? null,
      coverUrl(repair ? room.coverUrl : result.coverUrl) ?? null,
      duration,
      size,
      digest,
      now(),
      destination,
      width ?? null,
      height ?? null,
      width && height ? Math.min(width, height) : null,
      verifiedAudioTail ? 1 : 0,
      repair ? room.id : null,
    );
    return cache.entry(id);
  }

  async function acquire({ bvid, part }, signal, update) {
    const source = { bvid, part };
    let prior;
    for (const entry of cache.candidateParts(source)) {
      if (entry.destination !== destination || entry.repairRoomId || !retained(entry)) continue;
      if (!(await remote.request('verify', { file: describe(entry) }, signal, update))) continue;
      if (!entry.shortEdge || entry.shortEdge >= 720) return entry;
      prior ??= entry;
    }
    if (prior && cache.checkedSD(source)) return prior;
    try {
      const result = await remote.request('import', { source, cachedSD: Boolean(prior) }, signal, update);
      if (Number.isFinite(result.checkedAt)) cache.recordSD(source);
      if (prior && !result.id) return prior;
      return install(source, result);
    } catch (error) {
      signal.throwIfAborted();
      if (prior && ['network', 'processing', 'interrupted', 'limit'].includes(error.code)) return prior;
      throw error;
    }
  }
  return {
    source(id, expected) {
      const ref = lookup.get(id);
      if (ref && (!expected || ref.sourceId === expected)) return describe(cache.entry(ref.sourceId));
    },
    load(room, signal, update) {
      const key = room.bvid + '/' + room.part;
      let current = inFlight.get(key);
      if (!current) {
        const listeners = new Set();
        const promise = acquire(room, signal, (data) => {
          for (const listener of listeners) listener(data);
        }).finally(() => inFlight.delete(key));
        current = { promise, listeners };
        inFlight.set(key, current);
      }
      current.listeners.add(update);
      return current.promise;
    },
    async repair(room, file, plan, signal, update) {
      const result = await remote.request('repair', { file, plan }, signal, update);
      signal.throwIfAborted();
      return install(room, result, true);
    },
  };
}
