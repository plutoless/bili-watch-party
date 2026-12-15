import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, renameSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { resumeDeadline } from './room-opening.js';

// Hash the bytes actually read. A HEAD response, ETag, or successful PUT alone
// cannot establish that the publisher could restore this entire MP4.
async function fingerprint(stream, { output, limit = Infinity, signal } = {}) {
  const hash = createHash('sha256');
  let size = 0;
  await pipeline(stream, async function* (chunks) {
    for await (const chunk of chunks) {
      size += chunk.length;
      if (size > limit) throw new Error('Oversized private source');
      hash.update(chunk);
      yield chunk;
    }
  }, output ? createWriteStream(output, { flags: 'wx', mode: 0o600 }) :
    new Writable({ write(chunk, encoding, done) { done(); } }), { signal });
  if (!size) throw new Error('Empty private source');
  return { size, digest: hash.digest('hex') };
}

const objectKey = entry => `bwp/private-sources/v1/${entry.bvid}/${entry.part}/${entry.id}.mp4`;
const matches = (actual, entry) => actual.size === entry.size && actual.digest === entry.digest;

export function openSourceCache(db, mediaPath, now, store) {
  const legacy = !db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'private_sources'").get();
  db.exec(`
    CREATE TABLE IF NOT EXISTS private_sources (
      id TEXT PRIMARY KEY, bvid TEXT NOT NULL, part INTEGER NOT NULL,
      title TEXT, partTitle TEXT, duration REAL NOT NULL, size INTEGER, digest TEXT,
      latestEnd INTEGER, destination TEXT, uploaded INTEGER NOT NULL DEFAULT 0,
      deleting INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS private_source_parts ON private_sources(bvid, part);
    CREATE TABLE IF NOT EXISTS room_sources (
      roomId TEXT PRIMARY KEY REFERENCES paired_rooms(id),
      sourceId TEXT NOT NULL REFERENCES private_sources(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS room_source_refs ON room_sources(sourceId);
    CREATE TABLE IF NOT EXISTS source_readers (
      token TEXT PRIMARY KEY, roomId TEXT NOT NULL REFERENCES paired_rooms(id)
    );
    CREATE INDEX IF NOT EXISTS source_reader_rooms ON source_readers(roomId);
  `);
  const insert = db.prepare('INSERT INTO private_sources (id,bvid,part,title,partTitle,duration,size,digest,latestEnd) VALUES (?,?,?,?,?,?,?,?,?)');
  const attach = db.prepare('INSERT INTO room_sources VALUES (?,?)');
  const forRoom = db.prepare('SELECT sourceId FROM room_sources WHERE roomId = ?');
  const candidates = db.prepare('SELECT * FROM private_sources WHERE bvid = ? AND part = ? AND deleting = 0 ORDER BY rowid DESC');
  const clients = db.prepare(`
    SELECT 1 FROM room_sources r
    LEFT JOIN paired_room_terminals t ON t.roomId = r.roomId
    LEFT JOIN parked_rooms p ON p.roomId = r.roomId
    WHERE r.sourceId = ? AND (
      EXISTS (SELECT 1 FROM source_readers h WHERE h.roomId = r.roomId)
      OR t.outcome IN ('ending','end-unconfirmed')
      OR (t.outcome IS NULL AND (p.stoppedAt IS NULL OR p.stoppedAt > ?))
    ) LIMIT 1`);
  const pending = db.prepare("SELECT 1 FROM paired_rooms WHERE bvid = ? AND part = ? AND status IN ('queued','downloading','preparing') LIMIT 1");
  const needsFile = entry => Boolean(clients.get(entry.id, now() - resumeDeadline(0)));
  const busy = entry => needsFile(entry) || pending.get(entry.bvid, entry.part);
  const ended = db.prepare('UPDATE private_sources SET latestEnd = max(coalesce(latestEnd, ?), ?) WHERE id = (SELECT sourceId FROM room_sources WHERE roomId = ?)');
  const hold = db.prepare('INSERT INTO source_readers VALUES (?,?)');
  const release = db.prepare('DELETE FROM source_readers WHERE token = ? AND roomId = ?');
  const setDigest = db.prepare('UPDATE private_sources SET size = ?, digest = ? WHERE id = ?');
  const entries = db.prepare('SELECT * FROM private_sources ORDER BY rowid');
  const get = db.prepare('SELECT * FROM private_sources WHERE id = ?');
  const bindStore = db.prepare('UPDATE private_sources SET destination = ? WHERE id = ?');
  const uploaded = db.prepare('UPDATE private_sources SET uploaded = 1 WHERE id = ?');
  const retiring = db.prepare('UPDATE private_sources SET deleting = 1 WHERE id = ?');
  const forget = db.prepare('DELETE FROM private_sources WHERE id = ?');

  if (legacy) {
    // Old ready Rooms already have their own private path. Keep it in place
    // and fingerprint it lazily. Historical closure without a receipt stays pinned.
    for (const r of db.prepare(`SELECT r.*, p.stoppedAt, t.outcome FROM paired_rooms r
      LEFT JOIN parked_rooms p ON p.roomId = r.id LEFT JOIN paired_room_terminals t ON t.roomId = r.id
      WHERE r.status = 'ready'`).all()) {
      if (!/^[0-9a-f-]{36}$/.test(r.id) || !existsSync(mediaPath(r.id))) continue;
      insert.run(r.id, r.bvid, r.part, r.title, r.partTitle, r.duration, null, null, r.stoppedAt ?? (r.outcome ? now() : null));
      attach.run(r.id, r.id);
      if (r.outcome === 'failed' || r.outcome === 'finished') hold.run(randomUUID(), r.id);
    }
  }

  async function localMatch(entry, signal) {
    const actual = await fingerprint(createReadStream(mediaPath(entry.id)), { limit: entry.size ?? Infinity, signal });
    if (!entry.digest) {
      setDigest.run(actual.size, actual.digest, entry.id);
      Object.assign(entry, actual);
    }
    return matches(actual, entry);
  }

  async function verifyRemote(entry, signal, output) {
    signal = AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]);
    const stream = await store.get(objectKey(entry), signal);
    const actual = await fingerprint(stream, { output, limit: entry.size, signal });
    if (!matches(actual, entry)) throw new Error('Private backup differs from prepared source');
  }

  async function maintain(entry, signal) {
    if (entry.destination && entry.destination !== store.identity) return;
    const path = mediaPath(entry.id);
    if (!entry.deleting) {
      let verified = false;
      if (!entry.uploaded) {
        if (!await localMatch(entry, signal)) return;
        // Journal the destination before PUT, including an ambiguous PUT result.
        bindStore.run(store.identity, entry.id);
        await store.put(objectKey(entry), path, signal);
        await verifyRemote(entry, signal);
        verified = true;
        uploaded.run(entry.id);
      }
      if (busy(entry)) return;
      if (existsSync(path)) {
        if (!verified) await verifyRemote(entry, signal);
        if (busy(entry)) return;
        rmSync(path);
      }
      // The worker lock excludes another server. Claim synchronously after the
      // last await. New acquisitions skip this generation even across restart.
      const current = get.get(entry.id);
      if (current.latestEnd === null || now() < resumeDeadline(current.latestEnd) || busy(entry)) return;
      retiring.run(entry.id);
    }
    await store.remove(objectKey(entry), signal);
    forget.run(entry.id);
  }

  let running;
  let again = false;
  const stop = new AbortController();
  function clean() {
    if (!store || stop.signal.aborted) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        for (const entry of entries.all()) {
          if (stop.signal.aborted) return;
          try { await maintain(entry, stop.signal); }
          catch {
            if (!stop.signal.aborted) console.warn('Private source maintenance deferred; will retry.');
          }
        }
      } while (again);
    })().finally(() => { running = undefined; });
    return running;
  }

  return {
    clean,
    async close() { stop.abort(); await running; store?.close?.(); },
    pathForRoom: id => mediaPath(forRoom.get(id)?.sourceId ?? id),
    viewingEnded: (id, at) => ended.run(at, at, id),
    hold(id) { const token = randomUUID(); hold.run(token, id); return token; },
    release: (id, token) => release.run(token, id),
    async find(room, output, signal) {
      const reusable = candidates.all(room.bvid, room.part).filter(entry =>
        entry.latestEnd === null || now() < resumeDeadline(entry.latestEnd) || needsFile(entry));
      for (const entry of reusable) {
        if (await localMatch(entry, signal).catch(() => false)) return entry;
        signal.throwIfAborted();
      }
      for (const entry of reusable) {
        if (!store || entry.destination !== store.identity || !entry.digest) continue;
        try {
          await verifyRemote(entry, signal, output);
          renameSync(output, mediaPath(entry.id));
          return entry;
        } catch {
          await rm(output, { force: true });
          signal.throwIfAborted();
        }
      }
    },
    async install(room, output, duration, signal) {
      const id = randomUUID();
      const { size, digest } = await fingerprint(createReadStream(output), { signal });
      insert.run(id, room.bvid, room.part, room.title, room.partTitle, duration, size, digest, now());
      renameSync(output, mediaPath(id));
      return { id, duration, title: room.title, partTitle: room.partTitle };
    },
    attach: (roomId, entry) => attach.run(roomId, entry.id),
  };
}
