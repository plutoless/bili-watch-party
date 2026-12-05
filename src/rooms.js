import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openAdmission, openPairing } from './admission.js';
import { ImportError } from './importer.js';
import { createPresence } from './presence.js';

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

function openImportQueue(db, table, workRoot, mediaRoot) {
  const mediaPath = id => join(mediaRoot, id + '.mp4');
  rmSync(workRoot, { recursive: true, force: true });
  mkdirSync(workRoot, { recursive: true, mode: 0o700 });
  mkdirSync(mediaRoot, { recursive: true, mode: 0o700 });
  db.exec(`
    UPDATE ${table} SET status = 'failed', error = 'interrupted'
    WHERE status IN ('downloading', 'preparing', 'publishing')
  `);
  return {
    workRoot,
    mediaPath,
    find: db.prepare(`SELECT ${roomColumns} FROM ${table} WHERE id = ?`),
    next: db.prepare(`SELECT ${roomColumns} FROM ${table} WHERE status = 'queued' ORDER BY rowid LIMIT 1`),
    requeue: db.prepare(`
      UPDATE ${table} SET status = 'queued', error = NULL, duration = NULL, attempt = attempt + 1
      WHERE id = ? AND status IN ('failed', 'media-expired') AND attempt = ?
    `),
    setStatus: db.prepare(`UPDATE ${table} SET status = ?, error = ?, duration = ? WHERE id = ?`),
    setMetadata: db.prepare(`UPDATE ${table} SET title = ?, partTitle = ? WHERE id = ?`),
  };
}

export function openRooms(dataDir, importVideo, { now, retentionMs, r2Media }) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(dataDir, 'worker.sqlite'));
  let db;
  let admission;
  let pairing;
  let presence;
  let legacy;
  let paired;
  try {
    // A second server must not recover or process the same local queue.
    lock.exec('BEGIN IMMEDIATE');
    db = new DatabaseSync(join(dataDir, 'rooms.sqlite'));
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS rooms (${roomColumnsSchema}, UNIQUE (bvid, part));
      CREATE TABLE IF NOT EXISTS paired_rooms (${roomColumnsSchema}, pairingId TEXT);
      CREATE TABLE IF NOT EXISTS paired_room_terminals (
        roomId TEXT PRIMARY KEY REFERENCES paired_rooms(id) ON DELETE CASCADE,
        outcome TEXT NOT NULL CHECK(outcome IN ('ending', 'end-unconfirmed', 'ended', 'finished', 'failed'))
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
      CREATE TABLE IF NOT EXISTS ended_rooms (id TEXT PRIMARY KEY, endedAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS room_publications (
        roomId TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
        objectKey TEXT NOT NULL UNIQUE,
        duration REAL NOT NULL
      );
    `);
    // An interrupted process cannot recover an exact retirement receipt.
    db.exec("UPDATE paired_room_terminals SET outcome = 'end-unconfirmed' WHERE outcome = 'ending'");
    admission = openAdmission(db, now);
    pairing = openPairing(db, now);
    legacy = openImportQueue(db, 'rooms', join(dataDir, 'work'), join(dataDir, 'media'));
    // A rollback binary only reads the legacy table and legacy media paths.
    paired = openImportQueue(db, 'paired_rooms', join(dataDir, 'paired', 'work'), join(dataDir, 'paired', 'media'));
    presence = createPresence(db, now === Date.now ? () => performance.now() : now);
    for (const { id } of db.prepare(`
      SELECT id FROM rooms
      WHERE (status IN ('ready', 'media-expired') AND id IN (SELECT roomId FROM room_publications))
         OR (error = 'interrupted' AND id NOT IN (SELECT roomId FROM room_publications))
    `).all()) rmSync(legacy.mediaPath(id), { force: true });
    for (const { id } of db.prepare("SELECT id FROM paired_rooms WHERE error = 'interrupted'").all()) {
      rmSync(paired.mediaPath(id), { force: true });
    }
  } catch (error) {
    db?.close();
    lock.close();
    throw error;
  }

  const findLegacySource = db.prepare('SELECT id FROM rooms WHERE bvid = ? AND part = ?');
  // A deployment has one host account. Keep its request keys even after End.
  const findCreation = db.prepare('SELECT roomId, bvid, part FROM room_creations WHERE requestId = ?');
  const insertCreation = db.prepare('INSERT INTO room_creations VALUES (?, ?, ?, ?)');
  const newestEligibleRoom = db.prepare(`
    SELECT id FROM paired_rooms WHERE pairingId = ? ORDER BY rowid DESC LIMIT 1
  `);
  const ownsGuestSeat = db.prepare('SELECT 1 FROM paired_rooms WHERE id = ? AND pairingId = ?');
  const pairedTerminal = db.prepare('SELECT outcome FROM paired_room_terminals WHERE roomId = ?');
  const parkedRoom = db.prepare('SELECT position, stoppedAt FROM parked_rooms WHERE roomId = ?');
  const saveParkedRoom = db.prepare(`
    INSERT INTO parked_rooms VALUES (?, ?, ?)
    ON CONFLICT(roomId) DO UPDATE SET position = excluded.position, stoppedAt = excluded.stoppedAt
  `);
  const clearParkedRoom = db.prepare('DELETE FROM parked_rooms WHERE roomId = ?');
  const savePairedTerminal = db.prepare(`
    INSERT INTO paired_room_terminals VALUES (?, ?)
    ON CONFLICT(roomId) DO UPDATE SET outcome = excluded.outcome
    WHERE paired_room_terminals.outcome IN ('ending', 'end-unconfirmed')
      AND excluded.outcome IN ('ended', 'end-unconfirmed')
  `);
  // Approval may admit a guest to the viewing the host just created while unpaired.
  const assignLatestUnpairedRoom = db.prepare(`
    UPDATE paired_rooms SET pairingId = ?
    WHERE id = (SELECT roomId FROM room_creations ORDER BY rowid DESC LIMIT 1) AND pairingId IS NULL
  `);
  const pairedRoom = db.prepare('SELECT 1 FROM room_creations WHERE roomId = ?');
  const usesPairing = id => Boolean(pairedRoom.get(id));
  const insertLegacy = db.prepare('INSERT INTO rooms (id, bvid, part) VALUES (?, ?, ?)');
  const insertPaired = db.prepare('INSERT INTO paired_rooms (id, bvid, part, pairingId) VALUES (?, ?, ?, ?)');
  const publication = db.prepare('SELECT objectKey, duration FROM room_publications WHERE roomId = ?');
  const stage = db.prepare('INSERT INTO room_publications VALUES (?, ?, ?)');
  const expire = db.prepare(`
    UPDATE rooms SET status = 'media-expired', error = 'media-expired', duration = NULL
    WHERE id = ? AND status = 'ready'
      AND id IN (SELECT roomId FROM room_publications WHERE objectKey = ?)
  `);
  const discardPublication = db.prepare('DELETE FROM room_publications WHERE roomId = ?');
  const findEnded = db.prepare('SELECT 1 FROM ended_rooms WHERE id = ?');
  const markEnded = db.prepare('INSERT INTO ended_rooms VALUES (?, ?)');
  const removeRoom = db.prepare('DELETE FROM rooms WHERE id = ?');
  const expiredRooms = db.prepare('SELECT id FROM ended_rooms WHERE endedAt <= ?');
  const removeEnded = db.prepare('DELETE FROM ended_rooms WHERE id = ?');
  let job;
  let active;
  let scheduled;
  let closing = false;
  let preferredQueue = legacy;
  const mediaChecks = new Map();

  function get(id, queue = legacy) {
    const room = queue.find.get(id);
    if (!room) return null;
    const published = queue === legacy && publication.get(id);
    const playbackTerminal = queue === paired ? pairedTerminal.get(id)?.outcome : undefined;
    let mediaUrl = null;
    if (room.status === 'ready' && queue === legacy) {
      mediaUrl = published ? r2Media?.url(published.objectKey) ?? null : '/media/' + id + '.mp4';
    }
    return {
      ...room,
      error: room.error ? new ImportError(room.error).toJSON() : null,
      mediaUrl,
      ...(playbackTerminal && { playbackTerminal }),
      ...(mediaUrl && published && { mediaPublic: true }),
    };
  }

  async function refreshMedia(id) {
    const published = r2Media && publication.get(id);
    if (!published || legacy.find.get(id)?.status !== 'ready') return;
    const { objectKey } = published;
    let check = mediaChecks.get(id);
    if (check?.objectKey !== objectKey || (check.nextAt !== undefined && check.nextAt <= now())) {
      check = { objectKey };
      mediaChecks.set(id, check);
      // A transport or permission failure does not establish deletion.
      check.pending = r2Media.exists(objectKey).catch(() => undefined).then(exists => {
        if (exists === false && !closing) expire.run(id, objectKey);
      }).finally(() => {
        check.nextAt = now() + 5000;
        check.pending = undefined;
      });
    }
    await check.pending;
  }

  async function process(room, queue, signal) {
    let workDir;
    const { id } = room;
    const { setStatus, setMetadata, workRoot, mediaPath } = queue;
    let staged = queue === legacy && publication.get(id);
    let publishing = Boolean(staged);
    try {
      let duration = staged?.duration;
      if (!staged) {
        setStatus.run('downloading', null, null, id);
        workDir = await mkdtemp(join(workRoot, 'import-'));
        const output = join(workDir, 'ready.mp4');
        duration = await importVideo({
          source: { bvid: room.bvid, part: room.part },
          workDir,
          output,
          update(metadata) {
            if (metadata.status === 'preparing') setStatus.run('preparing', null, null, id);
            else setMetadata.run(metadata.title ?? null, metadata.partTitle ?? null, id);
          },
          signal,
        });
        signal.throwIfAborted();
        await rename(output, mediaPath(id));
        // Room end or shutdown can race the asynchronous rename.
        signal.throwIfAborted();
        if (r2Media && queue === legacy) {
          const objectKey = randomUUID();
          stage.run(id, objectKey, duration);
          staged = { objectKey, duration };
        }
      }
      if (staged) {
        publishing = true;
        setStatus.run('publishing', null, null, id);
        if (!r2Media) throw new Error('R2 配置不可用。');
        await r2Media.publish(staged.objectKey, mediaPath(id), signal);
        signal.throwIfAborted();
      }
      setStatus.run('ready', null, duration, id);
      if (staged) await rm(mediaPath(id), { force: true }).catch(() =>
        console.error('无法清理已发布视频的临时文件。请检查数据目录。'));
    } catch (error) {
      const failure = signal.aborted ? 'interrupted'
        : publishing ? 'publication' : error instanceof ImportError ? error.code : 'processing';
      setStatus.run('failed', failure, null, id);
    } finally {
      if (workDir) await rm(workDir, { force: true, recursive: true });
    }
  }

  function schedule() {
    if (active || scheduled || closing) return;
    scheduled = setImmediate(() => {
      scheduled = null;
      const otherQueue = preferredQueue === legacy ? paired : legacy;
      const preferred = preferredQueue.next.get();
      const queue = preferred ? preferredQueue : otherQueue;
      const room = preferred ?? otherQueue.next.get();
      if (!room) return;
      preferredQueue = queue === legacy ? paired : legacy;
      job = { id: room.id, controller: new AbortController() };
      active = process(room, queue, job.controller.signal)
        .catch(() => console.error('无法保存导入状态或清理临时文件。请检查数据目录。'))
        .finally(() => {
          job = null;
          active = null;
          schedule();
        });
    });
  }

  function sweep() {
    admission.sweep();
    for (const { id } of expiredRooms.all(now() - retentionMs)) {
      if (job?.id === id) continue;
      try {
        rmSync(legacy.mediaPath(id), { force: true });
        removeEnded.run(id);
      } catch {
        console.error('无法清理已结束房间的文件。请检查数据目录。');
      }
    }
  }

  sweep();
  const cleanup = setInterval(sweep, 60_000);
  cleanup.unref();
  schedule();
  return {
    admission,
    pairing,
    presence,
    usesPairing,
    latestRoom: pairingId => newestEligibleRoom.get(pairingId)?.id ?? null,
    guestEligible: (id, pairingId) => Boolean(pairingId && ownsGuestSeat.get(id, pairingId)),
    approvePairing(requestId) {
      return transaction(db, () => {
        if (!pairing.approve(requestId)) return false;
        assignLatestUnpairedRoom.run(requestId);
        return true;
      });
    },
    isEnded: id => Boolean(findEnded.get(id)),
    end(id) {
      if (!legacy.find.get(id)) return false;
      transaction(db, () => {
        markEnded.run(id, now());
        removeRoom.run(id);
      });
      if (job?.id === id) job.controller.abort();
      mediaChecks.delete(id);
      return true;
    },
    get,
    getPaired: id => get(id, paired),
    savePairedTerminal: (id, outcome) => transaction(db, () => {
      savePairedTerminal.run(id, outcome);
      clearParkedRoom.run(id);
    }),
    parkedRoom: id => parkedRoom.get(id),
    saveParkedRoom: (id, position, stoppedAt) => saveParkedRoom.run(id, position, stoppedAt),
    clearParkedRoom: id => clearParkedRoom.run(id),
    pairedSource(id, attempt) {
      const room = paired.find.get(id);
      if (room?.status === 'ready' && room.attempt === attempt && !pairedTerminal.get(id)) {
        return { path: paired.mediaPath(id), duration: room.duration };
      }
    },
    refreshMedia,
    mediaPath: legacy.mediaPath,
    submitLegacy({ bvid, part }) {
      const existing = findLegacySource.get(bvid, part);
      if (existing) return { created: false, room: get(existing.id) };
      const id = randomUUID();
      transaction(db, () => {
        insertLegacy.run(id, bvid, part);
        admission.createInvitation(id);
      });
      schedule();
      return { created: true, room: get(id) };
    },
    submit({ bvid, part }, requestId) {
      const existing = findCreation.get(requestId);
      if (existing) {
        if (existing.bvid !== bvid || existing.part !== part) return null;
        return { created: false, room: get(existing.roomId, paired) ?? { id: existing.roomId, status: 'ended' } };
      }
      const id = randomUUID();
      transaction(db, () => {
        insertPaired.run(id, bvid, part, pairing.active() ?? null);
        insertCreation.run(requestId, id, bvid, part);
      });
      schedule();
      return { created: true, room: get(id, paired) };
    },
    retry(id, attempt) {
      const room = get(id);
      if (!room) return null;
      if (room.error?.retryable && attempt === room.attempt) {
        if (room.status === 'media-expired') {
          // Allocate a fresh public key on reimport; the expired URL stays dead.
          transaction(db, () => {
            discardPublication.run(id);
            legacy.requeue.run(id, attempt);
          });
          mediaChecks.delete(id);
        } else {
          legacy.requeue.run(id, attempt);
        }
        schedule();
      }
      return get(id);
    },
    retryPaired(id, attempt) {
      const room = get(id, paired);
      if (room?.error?.retryable && paired.requeue.run(id, attempt).changes) schedule();
      return get(id, paired);
    },
    async close() {
      closing = true;
      job?.controller.abort();
      clearInterval(cleanup);
      clearImmediate(scheduled);
      await active;
      await Promise.allSettled([...mediaChecks.values()].map(check => check.pending));
      db.close();
      lock.close();
    },
  };
}
