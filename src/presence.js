import { randomUUID } from 'node:crypto';

const leaseMs = 8_000;

export function createPresence(db, now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS room_pages (
      roomId TEXT NOT NULL REFERENCES paired_rooms(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      tabId TEXT NOT NULL,
      pageId TEXT NOT NULL,
      generation INTEGER NOT NULL,
      binding TEXT,
      PRIMARY KEY (roomId, role, tabId)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS current_room_page ON room_pages(roomId, role) WHERE binding IS NOT NULL;
  `);
  const tab = db.prepare('SELECT pageId, generation, binding FROM room_pages WHERE roomId = ? AND role = ? AND tabId = ?');
  const owner = db.prepare('SELECT binding FROM room_pages WHERE roomId = ? AND role = ? AND binding IS NOT NULL');
  const retire = db.prepare('UPDATE room_pages SET binding = NULL WHERE roomId = ? AND role = ? AND binding IS NOT NULL');
  const claim = db.prepare(`
    INSERT INTO room_pages VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (roomId, role, tabId) DO UPDATE
    SET pageId = excluded.pageId, generation = excluded.generation, binding = excluded.binding
  `);
  const leases = new Map();

  const sessions = new Map();
  function occupy(id, role, replaced = false) {
    if (!sessions.has(id)) sessions.set(id, {});
    if (replaced || !(leases.get(id)?.[role] > now())) sessions.get(id)[role] = randomUUID();
    if (!leases.has(id)) leases.set(id, {});
    leases.get(id)[role] = now() + leaseMs;
  }

  const owns = (id, role, binding) => owner.get(id, role)?.binding === binding;

  return {
    owns,
    sharedLeaseMs(id) {
      const room = leases.get(id);
      return Math.max(0, Math.min(room.host, room.guest) - now());
    },
    sessions(id) {
      const active = this.view(id);
      const room = sessions.get(id);
      return { host: active.host && room.host, guest: active.guest && room.guest };
    },
    current: (id, role, binding) => owns(id, role, binding) && (leases.get(id)?.[role] ?? -Infinity) > now(),
    open(id, role, { tabId, pageId, generation, takeover }) {
      const previous = tab.get(id, role, tabId);
      if (previous && generation <= previous.generation) {
        if (!previous.binding || pageId !== previous.pageId || generation !== previous.generation) return null;
        occupy(id, role);
        return { binding: previous.binding };
      }
      if ((leases.get(id)?.[role] ?? -Infinity) > now() && takeover !== true) return { occupied: true };
      const binding = randomUUID();
      db.exec('BEGIN');
      try {
        retire.run(id, role);
        claim.run(id, role, tabId, pageId, generation, binding);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      occupy(id, role, true);
      return { binding };
    },
    renew(id, role, binding) {
      if (!owns(id, role, binding)) return false;
      occupy(id, role);
      return true;
    },
    // Once both leases expire, the last expiry is the start of continuous absence.
    lastLeaseExpiry(id) {
      const room = leases.get(id);
      return Math.max(room?.host ?? -Infinity, room?.guest ?? -Infinity);
    },
    view(id) {
      const room = leases.get(id);
      const time = now();
      return {
        host: (room?.host ?? -Infinity) > time,
        guest: (room?.guest ?? -Infinity) > time,
      };
    },
  };
}
