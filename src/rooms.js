import { openChat } from './room-chat.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ImportError, probeLegacySource } from './importer.js';
import { resumeDeadline } from './room-opening.js';
import { openSourceCache } from './source-cache.js';
import { createPresence } from './presence.js';

const requiresDowngrade = plan => plan === '480p' || plan === 'color-480p';
const firstPlaybackWindowMs = 24 * 60 * 60_000;
const roomColumns = 'id, bvid, part, title, partTitle, coverUrl, status, attempt, error, duration';
const roomColumnsSchema = `
  id TEXT PRIMARY KEY,
  bvid TEXT NOT NULL,
  part INTEGER NOT NULL,
  title TEXT,
  partTitle TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  attempt INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  duration REAL`;

function transaction(db, change) {
  db.exec('BEGIN');
  try {
    const result = change();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function openImportQueue(db, dataDir, macDirect) {
  const workRoot = join(dataDir, 'paired', 'work');
  const mediaRoot = join(dataDir, 'paired', 'media');
  const mediaPath = id => join(mediaRoot, id + '.mp4');
  if (!macDirect) {
    rmSync(workRoot, { recursive: true, force: true });
    mkdirSync(workRoot, { recursive: true, mode: 0o700 });
    mkdirSync(mediaRoot, { recursive: true, mode: 0o700 });
  }
  db.exec(`
    UPDATE paired_rooms SET status = 'failed', error = 'interrupted'
    WHERE status IN ('downloading', 'preparing')
  `);
  return {
    workRoot,
    mediaPath,
    find: db.prepare(`SELECT ${roomColumns}, firstPlaybackUntil FROM paired_rooms WHERE id = ?`),
    queued: db.prepare(`SELECT ${roomColumns} FROM paired_rooms WHERE status = 'queued' ORDER BY rowid`),
    requeue: db.prepare(`
      UPDATE paired_rooms SET status = 'queued', error = NULL, duration = NULL, attempt = attempt + 1
      WHERE id = ? AND status = 'failed' AND attempt = ?
    `),
    setStatus: db.prepare(`UPDATE paired_rooms SET status = ?, error = ?, duration = ? WHERE id = ?`),
    setMetadata: db.prepare(`UPDATE paired_rooms SET title = ?, partTitle = ?, coverUrl = ? WHERE id = ?`),
  };
}

function migrateFirstPlayback(db) {
  if (db.prepare('PRAGMA table_info(paired_rooms)').all().some(column => column.name === 'firstPlaybackUntil')) return;
  db.exec('ALTER TABLE paired_rooms ADD COLUMN firstPlaybackUntil INTEGER');
  // Both seats were required to release media. Once they entered, a confirmed
  // close leaves the same legacy rows for paused playback and a waiting Room.
  const trackedReaders = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'source_readers'").get();
  db.exec(`UPDATE paired_rooms SET status = 'expired' WHERE status = 'ready'
    AND NOT EXISTS (SELECT 1 FROM paired_room_terminals WHERE roomId = paired_rooms.id)
    AND NOT EXISTS (SELECT 1 FROM parked_rooms WHERE roomId = paired_rooms.id)
    ${trackedReaders ? 'AND NOT EXISTS (SELECT 1 FROM source_readers WHERE roomId = paired_rooms.id)' : ''}
    AND (SELECT count(DISTINCT role) FROM room_pages WHERE roomId = paired_rooms.id
      AND role IN ('host','guest')) < 2`);
}

export function openRooms(dataDir, importVideo, { now, privateStore, probeLegacy = probeLegacySource }) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(dataDir, 'worker.sqlite'));
  let db;
  let links;
  let presence;
  let paired;
  let cache, mac;
  try {
    // A second server must not recover or process the same local queue.
    lock.exec('BEGIN IMMEDIATE');
    db = new DatabaseSync(join(dataDir, 'rooms.sqlite'));
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS paired_rooms (${roomColumnsSchema}, pairingId TEXT);
      CREATE TABLE IF NOT EXISTS paired_room_terminals (
        roomId TEXT PRIMARY KEY REFERENCES paired_rooms(id) ON DELETE CASCADE,
        outcome TEXT NOT NULL CHECK(outcome IN ('ending', 'end-unconfirmed', 'ended', 'finished', 'failed'))
      );
      CREATE TABLE IF NOT EXISTS paired_room_terminal_errors (
        roomId TEXT PRIMARY KEY REFERENCES paired_room_terminals(roomId) ON DELETE CASCADE, error TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS parked_rooms (
        roomId TEXT PRIMARY KEY REFERENCES paired_rooms(id) ON DELETE CASCADE,
        position REAL NOT NULL,
        stoppedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS interrupted_rooms (
        roomId TEXT PRIMARY KEY REFERENCES paired_rooms(id), plan TEXT NOT NULL, generation TEXT NOT NULL
      );
      UPDATE interrupted_rooms SET plan='check-retry' WHERE plan='checking';
      CREATE TABLE IF NOT EXISTS room_creations (
        requestId TEXT PRIMARY KEY,
        roomId TEXT NOT NULL UNIQUE,
        bvid TEXT NOT NULL,
        part INTEGER NOT NULL
      );
    `);
    // An interrupted process cannot recover an exact retirement receipt.
    db.exec("UPDATE paired_room_terminals SET outcome = 'end-unconfirmed' WHERE outcome = 'ending'");

    presence = createPresence(db, now === Date.now ? () => performance.now() : now);
    transaction(db, () => {
      if (!db.prepare('PRAGMA table_info(paired_rooms)').all().some(column => column.name === 'coverUrl')) {
        db.exec('ALTER TABLE paired_rooms ADD COLUMN coverUrl TEXT');
      }
      migrateFirstPlayback(db);
      paired = openImportQueue(db, dataDir, importVideo.macDirect);
      cache = openSourceCache(db, paired, now, importVideo.macDirect ? undefined : privateStore, probeLegacy, importVideo);
      mac = cache.mac;
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'room_links'").get()) {
        // Old rows remain solely as source-retention and publisher-closure evidence.
        // Only Rooms with a new link row can be visited. Never restart a legacy import.
        db.exec(`UPDATE paired_rooms SET status = 'expired'
          WHERE status IN ('queued','downloading','preparing');
          DELETE FROM room_creations;
          DELETE FROM room_pages;
          DROP TABLE IF EXISTS pairing;
          CREATE TABLE room_links (
            roomId TEXT PRIMARY KEY REFERENCES paired_rooms(id), manager TEXT NOT NULL, viewer TEXT NOT NULL
          );`);
      }
      links = db.prepare('SELECT manager, viewer FROM room_links WHERE roomId = ?');
    });
    for (const { id } of db.prepare("SELECT id FROM paired_rooms WHERE error = 'interrupted'").all()) {
      if (!mac) rmSync(paired.mediaPath(id), { force: true });
    }
  } catch (error) {
    db?.close();
    lock.close();
    throw error;
  }

  // Creation retries return the original links even after a lost response.
  const findCreation = db.prepare('SELECT roomId, bvid, part FROM room_creations WHERE requestId = ?');
  const insertCreation = db.prepare('INSERT INTO room_creations VALUES (?, ?, ?, ?)');
  const pairedTerminal = db.prepare(`SELECT outcome,error FROM paired_room_terminals
    LEFT JOIN paired_room_terminal_errors USING (roomId) WHERE roomId = ?`);
  const chat = openChat(db, now);
  const parkedRoom = db.prepare('SELECT position, stoppedAt FROM parked_rooms WHERE roomId = ?');
  const saveParkedRoom = db.prepare(`
    INSERT INTO parked_rooms VALUES (?, ?, ?)
    ON CONFLICT(roomId) DO UPDATE SET position = excluded.position, stoppedAt = excluded.stoppedAt
  `);
  const clearParkedRoom = db.prepare('DELETE FROM parked_rooms WHERE roomId = ?');
  const interruption = db.prepare('SELECT plan, generation FROM interrupted_rooms WHERE roomId=?');
  const recordInterruption = db.prepare('INSERT INTO interrupted_rooms VALUES (?,?,?)');
  const changePlan = db.prepare('UPDATE interrupted_rooms SET plan=? WHERE roomId=? AND generation=?');
  const clearInterruption = db.prepare('DELETE FROM interrupted_rooms WHERE roomId=?');
  const saveTerminalError = db.prepare('INSERT INTO paired_room_terminal_errors VALUES (?, ?)');
  const savePairedTerminal = db.prepare(`
    INSERT INTO paired_room_terminals (roomId,outcome) VALUES (?, ?)
    ON CONFLICT(roomId) DO UPDATE SET outcome = excluded.outcome
    WHERE paired_room_terminals.outcome IN ('ending', 'end-unconfirmed')
      AND excluded.outcome IN ('ended', 'end-unconfirmed')
  `);
  const insertRoom = db.prepare('INSERT INTO paired_rooms (id, bvid, part) VALUES (?, ?, ?)');
  const insertLinks = db.prepare('INSERT INTO room_links VALUES (?, ?, ?)');
  const link = (id, token) => '/rooms/' + id + '#' + token;
  function creation(room, created) {
    const { manager, viewer } = links.get(room.id);
    return { created, room: { ...room, managementLink: link(room.id, manager), viewingLink: link(room.id, viewer) } };
  }
  const setFirstDeadline = db.prepare('UPDATE paired_rooms SET firstPlaybackUntil = ? WHERE id = ?');
  const claimPlaybackDispatch = db.prepare(`UPDATE paired_rooms SET firstPlaybackUntil = NULL
    WHERE id = ? AND status = 'ready' AND (firstPlaybackUntil IS NULL OR firstPlaybackUntil > ?)`);
  const expireDue = db.prepare(`UPDATE paired_rooms SET status = 'expired', firstPlaybackUntil = NULL
    WHERE status = 'ready' AND firstPlaybackUntil <= ?`);
  function cleanSources() {
    expireDue.run(now());
    chat.clean();
    return mac ? Promise.resolve() : cache.clean();
  }
  const stop = new AbortController();
  let localLookups = Promise.resolve();
  let imports = Promise.resolve();
  const macTasks = new Set();

  const progress = new Map();
  const downloads = new Map();
  const publishing = new Set();
  const checkingRepair = new Map();
  function reportProcessing(id, percent) {
    progress.set(id, Number.isInteger(percent) && percent > 0 && percent < 100 ? percent : undefined);
  }
  function stage(id, { status, processingPercent, readDownload }) {
    if (status === 'downloading' && readDownload) downloads.set(id, readDownload);
    else downloads.delete(id);
    paired.setStatus.run(status, null, null, id);
    if (status === 'preparing') reportProcessing(id, processingPercent);
    else progress.delete(id);
  }

  function getPaired(id) {
    const stored = paired.find.get(id);
    if (!stored) return null;
    const { firstPlaybackUntil, ...room } = stored;
    const time = now();
    if (firstPlaybackUntil != null && time >= firstPlaybackUntil) {
      expireDue.run(time);
      room.status = 'expired';
    }
    if (publishing.has(id)) room.status = 'publishing';
    const parked = parkedRoom.get(id);
    if (parked && time >= resumeDeadline(parked.stoppedAt)) chat.clear(id);
    const plan = interruption.get(id)?.plan;
    let repair = cache.repairState(id) ?? (checkingRepair.has(id) ? 'checking' : undefined);
    if (plan === 'original') repair = undefined;
    if (plan === 'checking') repair = 'checking';
    if (plan === 'check-retry' || plan && repair === 'failed' && plan !== 'irreparable') repair = 'retry';
    if (plan === 'irreparable') repair = 'failed';
    if (room.status === 'ready' && repair === 'processing') room.status = progress.has(id) ? 'preparing' : 'queued';
    if (room.status === 'ready' && repair === 'failed') {
      room.status = 'failed';
      room.error = 'repair-failed';
    }
    const terminal = pairedTerminal.get(id);
    const playbackTerminal = terminal?.outcome;
    return {
      ...room, ...(mac && (room.status === 'queued' || ['processing', 'checking'].includes(repair)) && importVideo.offline() && { macOffline: true }),
      ...(repair && { repair }), ...(plan && { recoveryPlan: requiresDowngrade(plan) ? '480p' : plan }),
      sourceQuality: room.status !== 'expired' ? cache.qualityForRoom(id) : undefined,
      ...(room.status === 'downloading' && downloads.has(id) && { download: downloads.get(id)() }),
      ...(room.status === 'preparing' && progress.has(id) && { processingPercent: progress.get(id) }),
      error: room.error ? new ImportError(room.error).toJSON() : null, mediaUrl: null,
      ...(playbackTerminal && { playbackTerminal }),
      ...(terminal?.error && { playbackError: JSON.parse(terminal.error) }),
    };
  }

  function markReady(id, entry) {
    transaction(db, () => {
      cache.attach(id, entry);
      paired.setMetadata.run(entry.title, entry.partTitle, entry.coverUrl ?? null, id);
      paired.setStatus.run('ready', null, entry.duration, id);
      setFirstDeadline.run(now() + firstPlaybackWindowMs, id);
    });
    void cleanSources();
  }

  async function process(room, signal) {
    let workDir, current = true;
    const { id } = room;
    const { setStatus, setMetadata, workRoot } = paired;
    function update(metadata) {
      if (!current || signal.aborted) return;
      if (['queued', 'downloading', 'preparing'].includes(metadata.status)) stage(id, metadata);
      else setMetadata.run(metadata.title ?? null, metadata.partTitle ?? null, metadata.coverUrl ?? null, id);
    }
    try {
      if (mac) {
        const entry = await mac.load(room, signal, update);
        signal.throwIfAborted();
        return markReady(id, entry);
      }
      workDir = await mkdtemp(join(workRoot, 'import-'));
      const output = join(workDir, 'ready.mp4');
      let entry = await cache.find(room, signal, { update });
      if (entry && !cache.verifiedPath(entry)) entry = undefined;
      const cachedSD = Boolean(entry && importVideo.inspectShortEdge && !(entry.shortEdge >= 720));
      if (!entry || cachedSD && !cache.checkedSD(room)) {
        let checkedAt, verifiedOutput, verifiedAudioTail = false;
        try {
          update({ status: 'downloading' });
          const duration = await importVideo({
            source: { bvid: room.bvid, part: room.part }, workDir, output, signal, cachedSD, now,
            onVerifiedAudioTail() { verifiedAudioTail = true; },
            onVerifiedOutput(proof) { verifiedOutput = proof; },
            onSDOnly(at) { checkedAt = at; },
            update,
          });
          signal.throwIfAborted();
          if (duration != null) {
            publishing.add(id);
            try { entry = await cache.install(paired.find.get(id), output, duration, signal, verifiedAudioTail, null, verifiedOutput); }
            finally { publishing.delete(id); }
          }
          if (checkedAt !== undefined) cache.recordSD(room, checkedAt);
        } catch (error) {
          signal.throwIfAborted();
          if (!cachedSD || error instanceof ImportError && !['network', 'processing', 'interrupted', 'limit'].includes(error.code)) throw error;
        }
      }
      signal.throwIfAborted();
      markReady(id, entry);
    } catch (error) {
      const failure = signal.aborted ? 'interrupted' : error instanceof ImportError ? error.code : 'processing';
      setStatus.run('failed', failure, null, id);
    } finally {
      current = false;
      downloads.delete(id);
      progress.delete(id);
      if (workDir) await rm(workDir, { force: true, recursive: true });
    }
  }

  function repairable(id) {
    const room = paired.find.get(id);
    const parked = parkedRoom.get(id);
    return room?.status === 'ready' && !pairedTerminal.get(id) && (parked
      ? interruption.get(id) && now() < resumeDeadline(parked.stoppedAt)
      : room.firstPlaybackUntil > now());
  }

  async function processRepair(id) {
    let workDir;
    reportProcessing(id);
    try {
      if (!repairable(id)) throw new Error('Expired Room repair');
      const room = paired.find.get(id);
      const recovery = interruption.get(id);
      const deadline = recovery ? resumeDeadline(parkedRoom.get(id).stoppedAt) : room.firstPlaybackUntil;
      const budget = Math.min(30 * 60_000, Math.max(0, deadline - now()));
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(budget)]);
      const path = await cache.repairInput(id, signal);
      if (!path) throw new Error('Retained repair input unavailable');
      const update = ({ processingPercent }) => {
        if (!signal.aborted && cache.repairState(id) === 'processing') reportProcessing(id, processingPercent);
      };
      let entry;
      if (mac) entry = await mac.repair(room, path, recovery?.plan, signal, update);
      else {
        workDir = await mkdtemp(join(paired.workRoot, 'repair-'));
        const output = join(workDir, 'candidate.mp4');
        const duration = recovery
          ? await importVideo.repairPlayback(path, output, room.duration, signal, update, recovery.plan)
          : await importVideo.repairTiming(path, output, room.duration, signal, update, () => repairable(id));
        if (!repairable(id)) throw new Error('Expired Room repair');
        entry = await cache.install(room, output, duration, signal, false, id);
      }
      transaction(db, () => {
        if (!repairable(id)) throw new Error('Expired Room repair');
        cache.completeRepair(id, entry);
        paired.setStatus.run('ready', null, entry.duration, id);
      });
    } catch (error) {
      const recovery = interruption.get(id);
      if (recovery && repairable(id)) {
        if (error.code === 'needs-480p' && ['picture', 'color'].includes(recovery.plan)) {
          changePlan.run(recovery.plan === 'color' ? 'color-480p' : '480p', id, recovery.generation);
          cache.reofferRepair(id);
        } else if (error instanceof ImportError && !error.retryable) {
          changePlan.run('irreparable', id, recovery.generation);
        }
      }
      cache.failRepair(id);
    } finally {
      progress.delete(id);
      if (workDir) await rm(workDir, { recursive: true, force: true });
      void cleanSources();
    }
  }

  function checkInterruption(id, generation) {
    const job = async () => {
      const live = () => repairable(id) && interruption.get(id)?.generation === generation;
      try {
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(Math.max(1,
          Math.min(30 * 60_000, resumeDeadline(parkedRoom.get(id).stoppedAt) - now())))]);
        const path = await cache.repairInput(id, signal);
        if (!path) throw new Error('Retained source unavailable');
        const plan = await importVideo.diagnoseInterruption(path, signal, parkedRoom.get(id).position);
        signal.throwIfAborted();
        if (live()) changePlan.run(plan, id, generation);
      } catch {
        if (live()) changePlan.run('check-retry', id, generation);
      }
    };
    const pending = job().finally(() => checkingRepair.delete(id));
    checkingRepair.set(id, pending);
  }

  function reportJobError() {
    console.error('无法保存导入状态或清理临时文件。请检查数据目录。');
  }

  function trackMac(task) {
    macTasks.add(task);
    void task.catch(reportJobError).finally(() => macTasks.delete(task));
  }

  function schedule(room) {
    const { signal } = stop;
    if (mac) return trackMac(process(room, signal));
    // Keep local verification bounded independently of restore, conversion and import.
    localLookups = localLookups.then(async () => {
      if (signal.aborted) return;
      const entry = await cache.findPreparedLocal(room, signal);
      if (signal.aborted) return;
      if (entry && cache.verifiedPath(entry)) {
        markReady(room.id, entry);
        return;
      }
      // Recheck all candidates at the head of this queue: an earlier Room may
      // have installed the same part since the local lookup missed.
      imports = imports.then(() => {
        if (!signal.aborted) return process(room, signal);
      }).catch(reportJobError);
    }).catch(() => {
      if (!signal.aborted) paired.setStatus.run('failed', 'processing', null, room.id);
    }).catch(reportJobError);
  }

  for (const room of paired.queued.all()) schedule(room);
  void cleanSources();
  function eligibleSource(id, attempt) {
    const room = getPaired(id);
    return room?.status === 'ready' && room.attempt === attempt && !room.playbackTerminal;
  }
  const sweep = setInterval(cleanSources, 60_000).unref();
  return {
    cleanSources,
    claimPlaybackDispatch: id => Boolean(claimPlaybackDispatch.run(id, now()).changes),
    offerRepair(id, path) {
      if (!importVideo.canRepairTiming || (!mac && !importVideo.repairTiming) || !repairable(id) || cache.repairState(id)) return;
      if (checkingRepair.has(id)) return checkingRepair.get(id);
      const checking = async () => {
        const local = mac ? mac.source(id, path?.sourceId) : path;
        if (local && await importVideo.canRepairTiming(local, stop.signal) && !stop.signal.aborted && repairable(id)) {
          cache.offerRepair(id, path);
        }
      };
      const job = checking().catch(() => {}).finally(() => checkingRepair.delete(id));
      checkingRepair.set(id, job);
      return job;
    },
    interruptPlayback(id, path, position, stoppedAt, decoderFailure) {
      const generation = randomUUID();
      const diagnose = decoderFailure && typeof importVideo.diagnoseInterruption === 'function';
      transaction(db, () => {
        saveParkedRoom.run(id, position, stoppedAt);
        cache.viewingEnded(id, stoppedAt);
        cache.resetRepair(id);
        recordInterruption.run(id, diagnose ? 'checking' : 'original', generation);
        if (diagnose) cache.offerRepair(id, path);
      });
      if (diagnose) checkInterruption(id, generation);
    },
    startRepair(id, downgrade = false) {
      if (!repairable(id)) return false;
      const recovery = interruption.get(id);
      if (recovery) {
        if (recovery.plan === 'check-retry' && !downgrade) {
          if (checkingRepair.has(id)) return false;
          changePlan.run('checking', id, recovery.generation);
          checkInterruption(id, recovery.generation);
          return true;
        }
        if (requiresDowngrade(recovery.plan) !== downgrade ||
            !downgrade && !['audio', 'picture', 'color'].includes(recovery.plan)) return false;
      } else if (downgrade) return false;
      if (!cache.claimRepair(id, Boolean(recovery))) return false;
      if (mac) trackMac(processRepair(id));
      else imports = imports.then(() => processRepair(id)).catch(reportJobError);
      return true;
    },
    holdSource: cache.hold,
    releaseSource: cache.release,
    presence, chat,
    access(id, token) {
      if (!token) return;
      const pair = links.get(id);
      if (pair?.manager === token) return { role: 'host', viewingLink: link(id, pair.viewer) };
      if (pair?.viewer === token) return { role: 'guest' };
    },
    getPaired,
    savePairedTerminal: (id, outcome, error) => transaction(db, () => {
      const prior = pairedTerminal.get(id)?.outcome;
      if (savePairedTerminal.run(id, outcome).changes && prior !== outcome && ['finished', 'failed', 'ended'].includes(outcome)) {
        if (error && outcome === 'failed') saveTerminalError.run(id, JSON.stringify(error));
        cache.viewingEnded(id, now());
      }
      setFirstDeadline.run(null, id);
      clearParkedRoom.run(id);
      clearInterruption.run(id);
    }),
    parkedRoom: id => parkedRoom.get(id),
    saveParkedRoom: (id, position, stoppedAt) => transaction(db, () => {
      setFirstDeadline.run(null, id);
      saveParkedRoom.run(id, position, stoppedAt);
      cache.viewingEnded(id, stoppedAt);
    }),
    clearParkedRoom: id => transaction(db, () => {
      clearParkedRoom.run(id);
      if (clearInterruption.run(id).changes) cache.resetRepair(id);
    }),
    macSource(id, attempt) {
      if (eligibleSource(id, attempt)) return mac?.source(id);
    },
    pairedSource(id, attempt) {
      if (!eligibleSource(id, attempt)) return;
      const source = cache.sourceForRoom(id);
      if (!source?.then) return source;
      return source.then(resolved => eligibleSource(id, attempt) ? resolved : undefined);
    },
    submit({ bvid, part }, requestId) {
      const existing = findCreation.get(requestId);
      if (existing) {
        if (existing.bvid !== bvid || existing.part !== part) return null;
        return creation(getPaired(existing.roomId), false);
      }
      const id = randomUUID();
      transaction(db, () => {
        insertRoom.run(id, bvid, part);
        insertLinks.run(id, randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url'));
        insertCreation.run(requestId, id, bvid, part);
      });
      const room = getPaired(id);
      schedule(room);
      return creation(room, true);
    },
    retryPaired(id, attempt) {
      const room = getPaired(id);
      if (room?.error?.retryable && paired.requeue.run(id, attempt).changes) schedule(getPaired(id));
      return getPaired(id);
    },
    async close() {
      stop.abort();
      clearInterval(sweep);
      await Promise.all([cache.close(), localLookups, imports, ...macTasks, ...checkingRepair.values()]);
      db.close();
      lock.close();
    },
  };
}
