import { randomUUID } from 'node:crypto';

const partner = role => role === 'host' ? 'guest' : 'host';

// Issued provider tokens cannot be recalled by changing a Room binding. Never
// reuse a channel across seat generations, even on same-page lease renewal.
export function createLiveSharing(presence, sign) {
  const rooms = new Map();
  function current(id) {
    const seats = presence.sessions(id);
    const old = rooms.get(id);
    if (old && old.seats.host === seats.host && old.seats.guest === seats.guest) return old;
    const room = { seats, channel: 'chat-' + randomUUID(), active: {}, issued: {}, barriers: old?.barriers ?? new Map() };
    for (const b of room.barriers.values()) {
      if (old.seats[b.role] !== seats[b.role]) b.resolve();
    }
    for (const role of ['host', 'guest']) {
      if (!seats[role] || old?.seats[role] !== seats[role]) continue;
      room.active[role] = old.active[role];
      if (old.issued[role]) {
        const barrier = Promise.withResolvers();
        const key = old.channel + role;
        room.barriers.set(key, { ...barrier, role, channel: old.channel });
        barrier.promise.then(() => room.barriers.delete(key));
      }
    }
    rooms.set(id, room);
    return room;
  }
  return {
    clear(id) { rooms.delete(id); },
    async transferred(id, role) {
      if (!rooms.has(id)) return true;
      const room = current(id);
      const pending = [...room.barriers.values()].filter(b => b.role !== role);
      if (!pending.length) return true;
      // Never confirm a live handoff on timeout. The same page can retry
      // while we wait for retirement or the remaining seat to expire.
      let timer;
      try {
        return await Promise.race([
          Promise.all(pending.map(b => b.promise)).then(() => true),
          new Promise(resolve => { timer = setTimeout(() => resolve(false), 3000).unref(); }),
        ]);
      } finally { clearTimeout(timer); }
    },
    sync(id, role, { active, channel, retired, renew }) {
      const room = current(id);
      room.active[role] = active === true;
      const pending = [...room.barriers.values()].filter(b => b.role === role);
      for (const b of pending) {
        if (retired === b.channel) b.resolve();
        else return { reset: b.channel };
      }
      const peer = partner(role);
      const present = Boolean(room.seats[peer]);
      if (channel && room.channel !== channel) return { reset: channel };
      if (!present || !(room.active[role] || room.active[peer])) return { present };
      if (!sign) return { present, unavailable: true };
      const uid = role === 'host' ? 1 : 2;
      room.issued[role] = true;
      return { present, leaseMs: presence.sharedLeaseMs(id), channel: room.channel, ...(channel !== room.channel || renew === true
        ? { grant: sign(room.channel, uid) } : {}) };
    },
  };
}
