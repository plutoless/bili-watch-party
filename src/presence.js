import { randomUUID } from 'node:crypto';

const leaseMs = 8_000;

export function createPresence(now) {
  const rooms = new Map();

  function seat(id, role, identity) {
    let room = rooms.get(id);
    if (!room) rooms.set(id, room = {});
    if (room[role]?.identity !== identity) {
      room[role] = { identity, generations: new Map(), current: null };
    }
    return room[role];
  }

  return {
    open(id, role, identity, { tabId, pageId, generation }) {
      const entry = seat(id, role, identity);
      const previous = entry.generations.get(tabId) ?? 0;
      const current = entry.current;
      if (generation < previous) return null;
      if (generation === previous) {
        if (current?.pageId !== pageId || current.tabId !== tabId || current.generation !== generation) return null;
        current.until = now() + leaseMs;
        return current.binding;
      }
      entry.generations.set(tabId, generation);
      const binding = randomUUID();
      entry.current = { tabId, pageId, generation, binding, until: now() + leaseMs };
      return binding;
    },
    renew(id, role, identity, binding) {
      const entry = rooms.get(id)?.[role];
      if (!entry) return 'missing';
      if (entry.identity !== identity) return 'superseded';
      if (entry.current?.binding !== binding) return 'superseded';
      entry.current.until = now() + leaseMs;
      return 'current';
    },
    view(id, guestIdentity) {
      const room = rooms.get(id);
      const time = now();
      return {
        host: (room?.host?.current?.until ?? -Infinity) > time,
        guest: Boolean(guestIdentity) && room?.guest?.identity === guestIdentity && room.guest.current.until > time,
      };
    },
    end: id => rooms.delete(id),
  };
}
