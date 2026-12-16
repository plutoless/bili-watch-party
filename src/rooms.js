import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ImportError, probeLegacySource } from './importer.js';
import { openSourceCache } from './source-cache.js';
import { createPresence } from './presence.js';

const firstPlaybackWindowMs = 24 * 60 * 60_000;
const roomColumns = 'id, bvid, part, title, partTitle, status, attempt, error, duration';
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

function openImportQueue(db, dataDir) {
  const workRoot = join(dataDir, 'paired', 'work');
  const mediaRoot = join(dataDir, 'paired', 'media');
  const mediaPath = id => join(mediaRoot, id + '.mp4');
  rmSync(workRoot, { recursive: true, force: true });
  mkdirSync(workRoot, { recursive: true, mode: 0o700 });
  mkdirSync(mediaRoot, { recursive: true, mode: 0o700 });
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
    setMetadata: db.prepare(`UPDATE paired_rooms SET title = ?, partTitle = ? WHERE id = ?`),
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
  let cache;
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
      migrateFirstPlayback(db);
      paired = openImportQueue(db, dataDir);
      cache = openSourceCache(db, paired, now, privateStore, probeLegacy, importVideo);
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
      rmSync(paired.mediaPath(id), { force: true });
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
  const parkedRoom = db.prepare('SELECT position, stoppedAt FROM parked_rooms WHERE roomId = ?');
  const saveParkedRoom = db.prepare(`
    INSERT INTO parked_rooms VALUES (?, ?, ?)
    ON CONFLICT(roomId) DO UPDATE SET position = excluded.position, stoppedAt = excluded.stoppedAt
  `);
  const clearParkedRoom = db.prepare('DELETE FROM parked_rooms WHERE roomId = ?');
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
    return cache.clean();
  }
  const stop = new AbortController();
  let localLookups = Promise.resolve();
  let imports = Promise.resolve();

  function getPaired(id) {
    const stored = paired.find.get(id);
    if (!stored) return null;
    const { firstPlaybackUntil, ...room } = stored;
    const time = now();
    if (firstPlaybackUntil != null && time >= firstPlaybackUntil) {
      expireDue.run(time);
      room.status = 'expired';
    }
    const terminal = pairedTerminal.get(id);
    const playbackTerminal = terminal?.outcome;
    return {
      ...room, error: room.error ? new ImportError(room.error).toJSON() : null, mediaUrl: null,
      ...(playbackTerminal && { playbackTerminal }),
      ...(terminal?.error && { playbackError: JSON.parse(terminal.error) }),
    };
  }

  function markReady(id, entry) {
    transaction(db, () => {
      cache.attach(id, entry);
      paired.setMetadata.run(entry.title, entry.partTitle, id);
      paired.setStatus.run('ready', null, entry.duration, id);
      setFirstDeadline.run(now() + firstPlaybackWindowMs, id);
    });
    void cleanSources();
  }

  async function process(room, signal) {
    let workDir;
    const { id } = room;
    const { setStatus, setMetadata, workRoot } = paired;
    try {
      setStatus.run('downloading', null, null, id);
      workDir = await mkdtemp(join(workRoot, 'import-'));
      const output = join(workDir, 'ready.mp4');
      let entry = await cache.find(room, signal);
      if (entry && !cache.verifiedPath(entry)) entry = undefined;
      const cachedSD = Boolean(entry && importVideo.inspectShortEdge && !(entry.shortEdge >= 720));
      if (!entry || cachedSD && !cache.checkedSD(room)) {
        let checkedAt, verifiedAudioTail = false;
        try {
          const duration = await importVideo({
            source: { bvid: room.bvid, part: room.part }, workDir, output, signal, cachedSD, now,
            onVerifiedAudioTail() { verifiedAudioTail = true; },
            onSDOnly(at) { checkedAt = at; },
            update(metadata) {
              if (metadata.status === 'preparing') setStatus.run('preparing', null, null, id);
              else setMetadata.run(metadata.title ?? null, metadata.partTitle ?? null, id);
            },
          });
          signal.throwIfAborted();
          if (duration != null) entry = await cache.install(paired.find.get(id), output, duration, signal, verifiedAudioTail);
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
      if (workDir) await rm(workDir, { force: true, recursive: true });
    }
  }

  function reportJobError() {
    console.error('无法保存导入状态或清理临时文件。请检查数据目录。');
  }

  function schedule(room) {
    const { signal } = stop;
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
  const sweep = setInterval(cleanSources, 60_000).unref();
  return {
    cleanSources,
    claimPlaybackDispatch: id => Boolean(claimPlaybackDispatch.run(id, now()).changes),
    holdSource: cache.hold,
    releaseSource: cache.release,
    presence,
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
    }),
    parkedRoom: id => parkedRoom.get(id),
    saveParkedRoom: (id, position, stoppedAt) => transaction(db, () => {
      setFirstDeadline.run(null, id);
      saveParkedRoom.run(id, position, stoppedAt);
      cache.viewingEnded(id, stoppedAt);
    }),
    clearParkedRoom: id => clearParkedRoom.run(id),
    pairedSource(id, attempt) {
      const eligible = room => room?.status === 'ready' && room.attempt === attempt && !room.playbackTerminal;
      const room = getPaired(id);
      if (!eligible(room)) return;
      const source = cache.sourceForRoom(id);
      if (!source?.then) return source;
      return source.then(resolved => eligible(getPaired(id)) ? resolved : undefined);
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
      await Promise.all([cache.close(), localLookups, imports]);
      db.close();
      lock.close();
    },
  };
}
