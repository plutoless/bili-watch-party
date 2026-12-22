import { downloadProgress } from './download-progress.js';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, renameSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ImportError } from './importer.js';
import { openingSourceIdentity } from './opening-native.js';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { resumeWindowMs } from './room-opening.js';

// Hash the bytes actually read. A HEAD response, ETag, or successful PUT alone
// cannot establish that the publisher could restore this entire MP4.
async function fingerprint(stream, { output, limit = Infinity, signal, meter } = {}) {
  const hash = createHash('sha256');
  let size = 0;
  await pipeline(stream, async function* (chunks) {
    for await (const chunk of chunks) {
      size += chunk.length;
      if (size > limit) throw new Error('Oversized private source');
      meter?.add(chunk.length);
      hash.update(chunk);
      yield chunk;
    }
  }, output ? createWriteStream(output, { flags: 'wx', mode: 0o600 }) :
    new Writable({ write(chunk, encoding, done) { done(); } }), { signal });
  if (!size) throw new Error('Empty private source');
  return { size, digest: hash.digest('hex') };
}

const sourceIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const objectKey = entry => `bwp/private-sources/v1/${entry.bvid}/${entry.part}/${entry.id}.mp4`;
const matches = (actual, entry) => actual.size === entry.size && actual.digest === entry.digest;

export function openSourceCache(db, { mediaPath, workRoot }, now, store, probeLegacy, { prepareCached, supports25Fps, nativeVideo, inspectShortEdge, inspectDimensions, largeOpening, supportsAudioTail, supportsAudioGaps }) {
  const localIdentities = new Map();
  const localReads = new Map();
  const restorations = new Map();
  const acquisitions = new Map();
  const legacy = !db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'private_sources'").get();
  db.exec(`
    CREATE TABLE IF NOT EXISTS private_sources (
      id TEXT PRIMARY KEY, bvid TEXT NOT NULL, part INTEGER NOT NULL,
      title TEXT, partTitle TEXT, duration REAL NOT NULL, size INTEGER, digest TEXT,
      latestEnd INTEGER, destination TEXT, backup TEXT NOT NULL DEFAULT 'new',
      deleting INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS anonymous_sd_checks (
      bvid TEXT NOT NULL, part INTEGER NOT NULL, checkedAt INTEGER NOT NULL, PRIMARY KEY(bvid, part)
    );
    CREATE INDEX IF NOT EXISTS private_source_parts ON private_sources(bvid, part);
    CREATE TABLE IF NOT EXISTS room_sources (
      roomId TEXT PRIMARY KEY REFERENCES paired_rooms(id),
      sourceId TEXT NOT NULL REFERENCES private_sources(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS room_source_repairs (
      roomId TEXT PRIMARY KEY REFERENCES paired_rooms(id), sourceId TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('offered','processing','complete','failed'))
    );
    UPDATE room_source_repairs SET state='failed' WHERE state='processing';
    CREATE INDEX IF NOT EXISTS room_source_refs ON room_sources(sourceId);
    CREATE TABLE IF NOT EXISTS source_readers (
      token TEXT PRIMARY KEY, roomId TEXT NOT NULL REFERENCES paired_rooms(id)
    );
    CREATE INDEX IF NOT EXISTS source_reader_rooms ON source_readers(roomId);
  `);
  // Older apps read only "prepared". Sources admitted by the wider profile must
  // still go through their existing local preparation path after a downgrade.
  const columns = db.prepare('PRAGMA table_info(private_sources)').all().map(column => column.name);
  for (const column of ['prepared', 'prepared_25', 'prepared_native_video', 'prepared_large_opening', 'prepared_audio_gaps', 'verified_audio_tail']) {
    if (!columns.includes(column)) db.exec(`ALTER TABLE private_sources ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
  }
  if (!columns.includes('firstVerifiedAt')) db.exec('ALTER TABLE private_sources ADD COLUMN firstVerifiedAt INTEGER');
  // Old unplayed backups have no upload date. Anchor them once, even after a downgrade.
  db.prepare(`UPDATE private_sources SET firstVerifiedAt = ?
    WHERE backup = 'verified' AND deleting = 0 AND firstVerifiedAt IS NULL AND latestEnd IS NULL`).run(now());
  if (!columns.includes('coverUrl')) db.exec('ALTER TABLE private_sources ADD COLUMN coverUrl TEXT');
  if (!columns.includes('shortEdge')) db.exec('ALTER TABLE private_sources ADD COLUMN shortEdge INTEGER');
  for (const column of ['width', 'height']) {
    if (!columns.includes(column)) db.exec(`ALTER TABLE private_sources ADD COLUMN ${column} INTEGER`);
  }
  if (!columns.includes('repairRoomId')) db.exec('ALTER TABLE private_sources ADD COLUMN repairRoomId TEXT');
  const dimensions = db.prepare('UPDATE private_sources SET width=?, height=?, shortEdge=? WHERE id=?');
  const qualityReads = new Map();
  const setShortEdge = db.prepare('UPDATE private_sources SET shortEdge = ? WHERE id = ?');
  const profiles = ['prepared'];
  if (supports25Fps || nativeVideo) profiles.push('prepared_25');
  if (nativeVideo) profiles.push('prepared_native_video');
  if (largeOpening) profiles.push('prepared_large_opening');
  if (supportsAudioGaps) profiles.push('prepared_audio_gaps');
  const preparedColumn = profiles.at(-1);
  const preparedValue = profiles.length > 1 ? `max(${profiles.join(',')})` : preparedColumn;
  const sourceFields = `id,bvid,part,title,partTitle,coverUrl,duration,size,digest,latestEnd,firstVerifiedAt,destination,backup,deleting,shortEdge,width,height,repairRoomId,
    verified_audio_tail AS verifiedAudioTail,
    CASE WHEN verified_audio_tail = 1 THEN ${supportsAudioTail ? 1 : 0} ELSE ${preparedValue} END AS prepared`;
  const markPrepared = db.prepare(`UPDATE private_sources SET ${preparedColumn} = 1 WHERE id = ?`);
  const upgradeRefs = db.prepare(`UPDATE room_sources SET sourceId = ? WHERE sourceId = ?
    AND NOT EXISTS (SELECT 1 FROM source_readers WHERE roomId = room_sources.roomId)
    AND NOT EXISTS (SELECT 1 FROM room_source_repairs WHERE roomId = room_sources.roomId)`);
  const upgrades = new Map();
  const insert = db.prepare(`INSERT INTO private_sources (id,bvid,part,title,partTitle,coverUrl,duration,size,digest,latestEnd,${preparedColumn},verified_audio_tail,repairRoomId) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const attach = db.prepare('INSERT INTO room_sources VALUES (?,?)');
  const forRoom = db.prepare('SELECT sourceId FROM room_sources WHERE roomId = ?');
  const repair = db.prepare('SELECT state,sourceId FROM room_source_repairs WHERE roomId=?');
  const offer = db.prepare("INSERT OR IGNORE INTO room_source_repairs(roomId,sourceId,state) VALUES (?,?,'offered')");
  const startRepair = db.prepare("UPDATE room_source_repairs SET state='processing' WHERE roomId=? AND state='offered'");
  const retryRepair = db.prepare("UPDATE room_source_repairs SET state='processing' WHERE roomId=? AND state='failed'");
  const resetRepair = db.prepare('DELETE FROM room_source_repairs WHERE roomId=?');
  const reofferRepair = db.prepare("UPDATE room_source_repairs SET state='offered' WHERE roomId=? AND state='processing'");
  const failRepair = db.prepare("UPDATE room_source_repairs SET state='failed' WHERE roomId=? AND state='processing'");
  const finishRepair = db.prepare("UPDATE room_source_repairs SET state='complete' WHERE roomId=? AND state='processing'");
  const switchSource = db.prepare('UPDATE room_sources SET sourceId=? WHERE roomId=? AND sourceId=?');
  const lastCheck = db.prepare('SELECT checkedAt FROM anonymous_sd_checks WHERE bvid = ? AND part = ?');
  const saveCheck = db.prepare('INSERT OR REPLACE INTO anonymous_sd_checks VALUES (?,?,?)');
  const forgetOldChecks = db.prepare('DELETE FROM anonymous_sd_checks WHERE checkedAt <= ?');
  const day = 24 * 60 * 60_000;
  const checkedSD = room => (lastCheck.get(room.bvid, room.part)?.checkedAt ?? -Infinity) + day > now();
  const candidates = db.prepare(`SELECT ${sourceFields} FROM private_sources WHERE bvid = ? AND part = ? AND deleting = 0 ORDER BY prepared DESC, rowid DESC`);
  const clients = db.prepare(`
    SELECT 1 FROM room_sources r JOIN paired_rooms room ON room.id = r.roomId
    LEFT JOIN paired_room_terminals t ON t.roomId = r.roomId
    LEFT JOIN parked_rooms p ON p.roomId = r.roomId
    WHERE r.sourceId = $sourceId AND (
      EXISTS (SELECT 1 FROM source_readers h WHERE h.roomId = r.roomId)
      OR t.outcome IN ('ending','end-unconfirmed')
      OR (t.outcome IS NULL AND room.status != 'expired'
        AND ($reuseAt IS NULL OR room.firstPlaybackUntil IS NULL OR room.firstPlaybackUntil > $reuseAt)
        AND (p.stoppedAt IS NULL OR p.stoppedAt > $parkedAfter))
    ) LIMIT 1`);
  const pending = db.prepare("SELECT 1 FROM paired_rooms WHERE bvid = ? AND part = ? AND status IN ('queued','downloading','preparing') LIMIT 1");
  // Cleanup respects recorded Room state through an in-flight sweep. New
  // acquisitions also check the first-playback deadline between sweeps.
  function needsFile(entry, reuseAt = null) {
    return Boolean(clients.get({ sourceId: entry.id, reuseAt, parkedAfter: now() - resumeWindowMs }));
  }
  function withinRetention(entry) {
    if (store && entry.destination === store.identity && entry.backup === 'verified') {
      const since = entry.latestEnd ?? entry.firstVerifiedAt;
      return since !== null && now() < since + 7 * day;
    }
    return entry.latestEnd !== null && now() < entry.latestEnd + day;
  }
  const busy = entry => upgrades.has(entry.id) || restorations.has(entry.id) || [...acquisitions.values()].includes(entry.id) ||
    needsFile(entry) || pending.get(entry.bvid, entry.part);
  const ended = db.prepare(`
    UPDATE private_sources SET latestEnd = max(coalesce(latestEnd, ?), ?)
    WHERE deleting = 0 AND (bvid, part) = (SELECT bvid, part FROM paired_rooms WHERE id = ?)
  `);
  const hold = db.prepare('INSERT INTO source_readers VALUES (?,?)');
  const release = db.prepare('DELETE FROM source_readers WHERE token = ? AND roomId = ?');
  const setDigest = db.prepare('UPDATE private_sources SET size = ?, digest = ? WHERE id = ?');
  const entries = db.prepare('SELECT * FROM private_sources ORDER BY rowid');
  const get = db.prepare(`SELECT ${sourceFields} FROM private_sources WHERE id = ?`);
  const bindStore = db.prepare('UPDATE private_sources SET destination = ? WHERE id = ?');
  const markRepair = db.prepare("UPDATE private_sources SET backup = 'repair' WHERE id = ?");
  const markVerified = db.prepare(`UPDATE private_sources SET backup = 'verified',
    firstVerifiedAt = coalesce(firstVerifiedAt, ?) WHERE id = ?`);
  const retiring = db.prepare('UPDATE private_sources SET deleting = 1 WHERE id = ?');
  const forget = db.prepare('DELETE FROM private_sources WHERE id = ?');

  if (legacy) {
    // Old ready Rooms already have their own private path. Keep it in place
    // and fingerprint it lazily. Historical closure without a receipt stays pinned.
    for (const r of db.prepare(`SELECT r.*, p.stoppedAt, t.outcome FROM paired_rooms r
      LEFT JOIN parked_rooms p ON p.roomId = r.id LEFT JOIN paired_room_terminals t ON t.roomId = r.id
      WHERE r.status IN ('ready', 'expired')`).all()) {
      if (!sourceIdPattern.test(r.id) || !existsSync(mediaPath(r.id))) continue;
      insert.run(r.id, r.bvid, r.part, r.title, r.partTitle, r.coverUrl ?? null, r.duration, null, null, r.stoppedAt ?? (r.outcome ? now() : null), 0, 0, null);
      attach.run(r.id, r.id);
      if (r.outcome === 'failed' || r.outcome === 'finished' || (r.status === 'ready' && !r.outcome && r.stoppedAt == null)) {
        hold.run(randomUUID(), r.id);
      }
    }
  }

  // A crash can interrupt the rename/attachment after the generation is
  // journaled. Detached backups already age from their first verification.
  for (const entry of db.prepare(`SELECT s.* FROM private_sources s WHERE latestEnd IS NULL
    AND firstVerifiedAt IS NULL
    AND NOT EXISTS (SELECT 1 FROM room_sources r WHERE r.sourceId = s.id)`).all()) {
    if (!entry.destination && !existsSync(mediaPath(entry.id))) forget.run(entry.id);
    else db.prepare('UPDATE private_sources SET latestEnd = ? WHERE id = ?').run(now(), entry.id);
  }

  async function localMatch(entry, signal) {
    const path = mediaPath(entry.id);
    const identity = openingSourceIdentity(path);
    if (!identity) return false;
    if (entry.digest && localIdentities.get(entry.id) === identity) return true;
    const key = `${entry.id}/${identity}`;
    if (!localReads.has(key)) {
      const read = async () => {
        if (!entry.digest) await probeLegacy(path, entry.duration, stop.signal);
        return fingerprint(createReadStream(path), { limit: entry.size ?? Infinity, signal: stop.signal });
      };
      localReads.set(key, read().finally(() => localReads.delete(key)));
    }
    const actual = await localReads.get(key);
    signal.throwIfAborted();
    if (identity !== openingSourceIdentity(path)) return false;
    if (!entry.digest) {
      setDigest.run(actual.size, actual.digest, entry.id);
      Object.assign(entry, actual);
    }
    if (!matches(actual, entry)) return false;
    localIdentities.set(entry.id, identity);
    return true;
  }

  async function verifyRemote(entry, signal, output, meter) {
    signal = AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]);
    const stream = await store.get(objectKey(entry), signal);
    const actual = await fingerprint(stream, { output, limit: entry.size, signal, meter });
    if (!matches(actual, entry)) throw new Error('Private backup differs from prepared source');
  }

  function restore(entry, update) {
    if (!store || stop.signal.aborted || entry.destination !== store.identity || !entry.digest ||
        get.get(entry.id)?.deleting !== 0) return false;
    const existing = restorations.get(entry.id);
    const meter = existing?.meter ?? downloadProgress('movie', entry.size);
    update?.({ status: 'downloading', readDownload: meter.read });
    if (existing) return existing.transfer;
    const transfer = (async () => {
      const directory = await mkdtemp(join(workRoot, 'restore-'));
      const output = join(directory, 'verified.mp4');
      try {
        await verifyRemote(entry, stop.signal, output, meter);
        const path = mediaPath(entry.id);
        renameSync(output, path);
        localIdentities.set(entry.id, openingSourceIdentity(path));
        return true;
      } catch { return false; }
      finally { await rm(directory, { recursive: true, force: true }); }
    })().finally(() => restorations.delete(entry.id));
    restorations.set(entry.id, { meter, transfer });
    return transfer;
  }

  function reclaimLocal(entry) {
    // Keep local recovery bytes for an unfinished PUT or repair until the store returns.
    if (entry.destination && entry.backup !== 'verified') return;
    if (withinRetention(entry) || busy(entry)) return;
    if (candidates.all(entry.bvid, entry.part).some(other => withinRetention(other) || needsFile(other))) return;
    // No await between checking references and unlinking this registered generation.
    rmSync(mediaPath(entry.id), { force: true });
    localIdentities.delete(entry.id);
    if (!entry.destination) forget.run(entry.id);
  }

  async function maintain(entry, signal) {
    if (entry.destination && entry.destination !== store.identity) return;
    const path = mediaPath(entry.id);
    if (!entry.deleting) {
      let verified = false;
      if (entry.backup !== 'verified') {
        if (!await localMatch(entry, signal)) return;
        // Journal the destination before PUT, including an ambiguous PUT result.
        bindStore.run(store.identity, entry.id);
        const wrote = await store.put(objectKey(entry), path, signal, { repair: entry.backup === 'repair' });
        // A successful PUT establishes ownership even when its read-back fails.
        if (wrote !== false) markRepair.run(entry.id);
        await verifyRemote(entry, signal);
        verified = true;
        markVerified.run(now(), entry.id);
      }
      if (busy(entry)) return;
      if (existsSync(path)) {
        if (!verified) {
          try { await verifyRemote(entry, signal); }
          catch (error) {
            // This generation was verified before. Repair from matching local
            // bytes on a subsequent pass; keep them through this failed check.
            markRepair.run(entry.id);
            throw error;
          }
        }
        if (busy(entry)) return;
        rmSync(path);
        localIdentities.delete(entry.id);
      }
      // The worker lock excludes another server. Claim synchronously after the
      // last await. New acquisitions skip this generation even across restart.
      const current = get.get(entry.id);
      if (withinRetention(current) || busy(entry)) return;
      // A fallback import can produce another generation of the same BV/part.
      // All its Rooms share the remote retention deadline.
      if (candidates.all(entry.bvid, entry.part).some(other => needsFile(other))) return;
      retiring.run(entry.id);
    }
    await store.remove(objectKey(entry), signal);
    forget.run(entry.id);
  }

  // A Room requesting a backup need not wait behind the background sweep.
  const maintaining = new Map();
  const failedBackups = new Set();
  function maintainOnce(entry) {
    if (maintaining.has(entry.id)) return maintaining.get(entry.id);
    const task = maintain(entry, stop.signal).catch(() => {
      if (!stop.signal.aborted) console.warn('Private source maintenance deferred; will retry.');
    }).finally(() => {
      maintaining.delete(entry.id);
      const result = get.get(entry.id);
      if (result && !result.deleting && result.backup !== 'verified') failedBackups.add(entry.id);
      else failedBackups.delete(entry.id);
    });
    maintaining.set(entry.id, task);
    return task;
  }

  async function exactInput(id, sourceId, signal) {
    if (!sourceId || forRoom.get(id)?.sourceId !== sourceId) return;
    const entry = get.get(sourceId);
    const available = await localMatch(entry, signal).catch(() => false) || await restore(entry);
    if (available && !signal.aborted && forRoom.get(id)?.sourceId === sourceId) return verifiedPath(entry);
  }

  let running;
  let again = false;
  const stop = new AbortController();
  function clean() {
    if (stop.signal.aborted) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    forgetOldChecks.run(now() - day);
    const pass = async () => {
      do {
        again = false;
        for (const entry of entries.all()) {
          if (stop.signal.aborted) return;
          if (!sourceIdPattern.test(entry.id)) continue;
          try {
            if (store) await maintainOnce(entry);
            else reclaimLocal(entry);
          } catch {
            if (!stop.signal.aborted) console.warn('Private source maintenance deferred; will retry.');
          }
        }
      } while (again);
    };
    // Local unlinking is synchronous. A subsequent request can see new releases
    // even in the same turn; only network maintenance needs coalescing.
    if (!store) return pass();
    running = pass().finally(() => { running = undefined; });
    return running;
  }

  async function install(room, output, duration, signal, verifiedAudioTail = false, repairRoomId = null, verifiedOutput) {
    const id = randomUUID();
    const proof = verifiedOutput?.identity && openingSourceIdentity(output) === verifiedOutput.identity ? verifiedOutput : undefined;
    const { size, digest } = proof ?? await fingerprint(createReadStream(output), { signal });
    const quality = proof?.quality ?? await inspectDimensions?.(output, signal).catch(() => undefined);
    signal.throwIfAborted();
    insert.run(id, room.bvid, room.part, room.title, room.partTitle, room.coverUrl ?? null, duration, size, digest, room.latestEnd ?? null, verifiedAudioTail ? 0 : 1, verifiedAudioTail ? 1 : 0, repairRoomId);
    try { renameSync(output, mediaPath(id)); }
    catch (error) { forget.run(id); throw error; }
    if (quality) dimensions.run(quality.width, quality.height, Math.min(quality.width, quality.height), id);
    localIdentities.set(id, openingSourceIdentity(mediaPath(id)));
    return { id, prepared: 1, verifiedAudioTail, duration, title: room.title, partTitle: room.partTitle, coverUrl: room.coverUrl };
  }

  function preparedEntry(entry, signal, update) {
    if (entry.prepared || !prepareCached) return entry;
    update?.({ status: 'preparing' });
    if (upgrades.has(entry.id)) return upgrades.get(entry.id);
    async function upgrade() {
      const directory = await mkdtemp(join(workRoot, 'prepare-'));
      try {
        const output = join(directory, 'prepared.mp4');
        const result = await prepareCached(mediaPath(entry.id), output, entry.duration, signal, { bvid: entry.bvid, part: entry.part }, { verifiedAudioTail: Boolean(entry.verifiedAudioTail), ...(update && { update }) });
        signal.throwIfAborted();
        if (result.reuse) {
          markPrepared.run(entry.id);
          return entry;
        }
        const replacement = await install(entry, output, result.duration, signal, result.verifiedAudioTail);
        // A historical unconfirmed reader retains its original bytes. All eligible
        // Rooms switch together after the new immutable generation is complete.
        upgradeRefs.run(replacement.id, entry.id);
        return replacement;
      } finally { await rm(directory, { recursive: true, force: true }); }
    }
    const job = upgrade().finally(() => upgrades.delete(entry.id));
    upgrades.set(entry.id, job);
    return job;
  }
  function reusableSources(room) {
    const reuseAt = now();
    return candidates.all(room.bvid, room.part).filter(entry => !entry.repairRoomId && (withinRetention(entry) || needsFile(entry, reuseAt)));
  }

  function verifiedPath(entry) {
    const path = mediaPath(entry.id);
    const known = localIdentities.get(entry.id);
    if (known && known === openingSourceIdentity(path)) return path;
  }

  async function preferred(entry, signal) {
    if (!inspectShortEdge) return true;
    if (entry.shortEdge == null) {
      entry.shortEdge = await inspectShortEdge(mediaPath(entry.id), signal);
      setShortEdge.run(entry.shortEdge, entry.id);
    }
    return entry.shortEdge >= 720;
  }

  function verifiedSource(entry) {
    const path = verifiedPath(entry);
    if (!path || entry.verifiedAudioTail && !supportsAudioTail) return;
    return { path, duration: entry.duration,
      ...(entry.verifiedAudioTail && { verifiedTailIdentity: localIdentities.get(entry.id) }) };
  }

  async function findPreparedLocal(room, signal) {
    const reusable = reusableSources(room);
    let fallback;
    for (const entry of reusable) {
      signal.throwIfAborted();
      if (!entry.prepared || !entry.digest || !await localMatch(entry, signal).catch(() => false)) continue;
      if (await preferred(entry, signal).catch(() => false)) return entry;
      fallback ??= entry;
    }
    // A remote or unclassified HD generation gets a chance in find(). A known
    // SD-only hit can complete while the import queue is busy with another BV.
    if (fallback && checkedSD(room) && reusable.every(entry => entry.shortEdge > 0 && entry.shortEdge < 720)) {
      return fallback;
    }
  }

  async function find(room, signal, { skipped, recordFailure, update } = {}) {
    const reusable = reusableSources(room).filter(entry =>
      entry.id !== skipped && (skipped === undefined || entry.duration === room.duration));
    let fallback;
    const tried = new Set();
    for (const acquire of [entry => localMatch(entry, signal), entry => restore(entry, update)]) {
      for (const entry of reusable) {
        if (tried.has(entry.id) || fallback && entry.shortEdge > 0 && entry.shortEdge < 720) continue;
        signal.throwIfAborted();
        if (!await Promise.resolve(acquire(entry)).catch(() => false)) continue;
        tried.add(entry.id);
        try {
          const prepared = await preparedEntry(entry, signal, update);
          if (skipped !== undefined || await preferred(prepared, signal).catch(() => false)) return prepared;
          fallback ??= prepared;
        } catch (error) {
          signal.throwIfAborted();
          recordFailure?.(error);
        }
      }
    }
    return fallback;
  }
  return {
    clean,
    async close() {
      stop.abort();
      await Promise.allSettled([running, ...maintaining.values(), ...acquisitions.keys(), ...Array.from(restorations.values(), r => r.transfer), ...upgrades.values(), ...qualityReads.values()]);
      store?.close?.();
    },
    repairState: id => repair.get(id)?.state,
    offerRepair(id, path) {
      const ref = forRoom.get(id);
      if (ref && path && (path.sourceId === ref.sourceId || verifiedPath(get.get(ref.sourceId)) === path)) {
        offer.run(id, ref.sourceId);
      }
    },
    resetRepair: id => resetRepair.run(id),
    reofferRepair: id => reofferRepair.run(id),
    claimRepair: (id, retry) => Boolean(startRepair.run(id).changes || retry && retryRepair.run(id).changes),
    failRepair: id => failRepair.run(id),
    exactInput,
    repairInput: (id, signal) => exactInput(id, repair.get(id)?.sourceId, signal),
    completeRepair(id, entry) {
      // Caller owns the transaction. Switch only this Room, after validation.
      const { sourceId } = repair.get(id);
      if (!switchSource.run(entry.id, id, sourceId).changes || !finishRepair.run(id).changes) {
        throw new Error('Superseded Room repair');
      }
    },
    qualityForRoom(id) {
      const ref = forRoom.get(id);
      if (!ref) return;
      const entry = get.get(ref.sourceId);
      if (entry.width && entry.height) return { width: entry.width, height: entry.height };
      // Older generations have no stored dimensions. Inspect only retained, verified local bytes.
      if (!inspectDimensions || qualityReads.has(entry.id) || stop.signal.aborted) return;
      const read = async () => {
        if (!await localMatch(entry, stop.signal)) return;
        const { width, height } = await inspectDimensions(mediaPath(entry.id), stop.signal);
        if (verifiedPath(entry)) dimensions.run(width, height, Math.min(width, height), entry.id);
      };
      qualityReads.set(entry.id, read().catch(() => {}).finally(() => qualityReads.delete(entry.id)));
    },
    macSource(id) {
      const ref = forRoom.get(id);
      const entry = ref && get.get(ref.sourceId);
      if (!store || stop.signal.aborted || !entry || entry.deleting ||
          entry.destination && entry.destination !== store.identity) return;
      if (entry.backup !== 'verified') {
        if (failedBackups.delete(entry.id)) return;
        void maintainOnce(entry);
        return { pending: true };
      }
      if (entry.destination !== store.identity || !entry.prepared || !entry.digest ||
          entry.verifiedAudioTail && !supportsAudioTail) return;
      return { reference: { sourceId: entry.id }, key: objectKey(entry), digest: entry.digest, size: entry.size, duration: entry.duration,
        verifiedAudioTail: Boolean(entry.verifiedAudioTail), path: verifiedPath(entry) };
    },
    sourceForRoom(id) {
      const ref = forRoom.get(id);
      if (stop.signal.aborted || !ref) return;
      const entry = get.get(ref.sourceId);
      if (entry.deleting) return;
      if (entry.prepared || !prepareCached) {
        const source = verifiedSource(entry);
        if (source) return source;
      }
      const acquisition = (async () => {
        let failure;
        function recordFailure(error) {
          if (!failure || failure.retryable === undefined && error.retryable !== undefined) failure = error;
        }
        const available = await localMatch(entry, stop.signal).catch(() => false) || await restore(entry);
        if (entry.repairRoomId) {
          if (!available) throw new ImportError('repair-unavailable');
          if (!entry.prepared) throw new ImportError('format');
          return verifiedSource(entry);
        }
        if (available) {
          try {
            await preparedEntry(entry, stop.signal);
            return verifiedSource(get.get(forRoom.get(id).sourceId));
          } catch (error) { recordFailure(error); }
        }
        const sibling = await find(entry, stop.signal, { skipped: entry.id, recordFailure });
        if (sibling) {
          upgradeRefs.run(sibling.id, entry.id);
          if (forRoom.get(id)?.sourceId === sibling.id) return verifiedSource(sibling);
        }
        if (failure) throw failure;
      })().finally(() => acquisitions.delete(acquisition));
      acquisitions.set(acquisition, entry.id);
      return acquisition;
    },
    viewingEnded: (id, at) => ended.run(at, at, id),
    hold(id) { const token = randomUUID(); hold.run(token, id); return token; },
    release: (id, token) => release.run(token, id),
    findPreparedLocal,
    checkedSD,
    recordSD: (room, at) => saveCheck.run(room.bvid, room.part, at),
    verifiedPath,
    find,
    install,
    attach: (roomId, entry) => attach.run(roomId, entry.id),
  };
}
