import { randomUUID } from 'node:crypto';

const roles = ['host', 'guest'];

// Mutate room authority synchronously. Native outcomes return against the exact
// publication reserved before calling the adapter.
export function createRoomOpening(id, { media, room, source, seatCurrent, guestEligible }) {
  let revision = randomUUID();
  let attempt;
  let seats = {};
  let phase = 'waiting';
  let failure;
  let active;
  let retiring;

  function reset(reason) {
    const old = active;
    active = undefined;
    seats = {};
    phase = 'waiting';
    revision = randomUUID();
    failure = reason;
    if (!old?.publication) return;
    retiring = old;
    old.reason = reason;
    settleRetirement(old, () => old.publication.retire());
  }

  function settleRetirement(opening, check) {
    opening.cleanup = Promise.resolve().then(check).catch(() => false).then(exact => {
      if (retiring !== opening) return;
      if (exact === true) {
        retiring = undefined;
        failure = opening.reason;
      } else failure = 'cleanup';
    }).finally(() => { opening.cleanup = undefined; });
  }

  function bothCurrent() {
    return guestEligible() && roles.every(role => seats[role] && seatCurrent(role, seats[role].seat));
  }

  function refresh() {
    const current = room();
    if (phase === 'playing') {
      // Ordinary presence changes leave a healthy publication running.
      if (!guestEligible()) reset('revoked');
      return;
    }
    if (current?.attempt !== attempt) {
      reset();
      attempt = current?.attempt;
    } else if (roles.some(role => seats[role] && !seatCurrent(role, seats[role].seat))) {
      reset('seat-changed');
    } else if (phase !== 'waiting' && current?.status !== 'ready') {
      reset();
    }
    const old = retiring;
    if (old && !old.cleanup) settleRetirement(old, () => old.publication.reconcileClose());
  }

  function prepare() {
    if (phase !== 'waiting' || retiring || !bothCurrent()) return;
    const admitted = source(attempt);
    if (!admitted) return;
    phase = 'preparing';
    const opening = active = {};
    const current = () => {
      if (active !== opening) return false;
      if (phase === 'playing') return true;
      const currentRoom = room();
      return currentRoom?.attempt === attempt && currentRoom.status === 'ready' && bothCurrent();
    };
    const lost = () => { if (active === opening) reset('unavailable'); };
    try {
      opening.publication = media.prepare({ roomId: id, attempt, revision, source: admitted, isCurrent: current,
        onLoss: () => queueMicrotask(lost) });
      void opening.publication.prepared.then(() => {
        if (active !== opening) return;
        if (current()) phase = 'receiving';
        else reset('seat-changed');
      }, lost);
    } catch {
      lost();
    }
  }

  function release(opening) {
    phase = 'releasing';
    const current = () => {
      if (active !== opening || phase !== 'releasing') return false;
      const currentRoom = room();
      return currentRoom?.attempt === attempt && currentRoom.status === 'ready' && bothCurrent();
    };
    const dispatch = () => {
      if (!current()) return false;
      opening.dispatched = true;
      return true;
    };
    void Promise.resolve().then(() => current() && opening.publication.release(current, dispatch)).then(receipt => {
      if (active !== opening) return;
      if (receipt === true && current()) phase = 'playing';
      else reset('unavailable');
    }, () => { if (active === opening) reset('unavailable'); });
  }

  function project(role, binding) {
    const seat = seats[role];
    const owns = Boolean(binding && seat?.seat === binding);
    if (owns && phase === 'receiving' && bothCurrent() && !seat.receiver) {
      try {
        seat.receiver = active.publication.bind(role);
      } catch {
        reset('unavailable');
      }
    }
    return {
      revision, phase, failure, retiring: Boolean(retiring),
      canCancel: role === 'host' && !retiring && phase !== 'playing' && !active?.dispatched &&
        roles.some(role => seats[role]),
      seats: Object.fromEntries(roles.map(role => [role, seats[role]?.status ?? 'idle'])),
      ...(owns && phase === 'receiving' && bothCurrent() && { receiver: seat.receiver }),
      ...(owns && phase === 'playing' && { receiving: true }),
    };
  }

  return {
    refresh,
    observe(role, binding) {
      refresh();
      if (binding) prepare();
      return project(role, binding);
    },
    command(role, binding, { action, revision: expected, publication, proof }) {
      refresh();
      if (expected !== revision || retiring || phase === 'playing') return false;
      if (action === 'cancel') {
        if (role !== 'host' || active?.dispatched) return false;
        reset('cancelled');
        return true;
      }
      if (action === 'confirm') {
        if (room()?.status === 'failed') return false;
        seats[role] ??= { seat: binding, status: 'confirmed' };
        failure = undefined;
        prepare();
        return true;
      }
      const seat = seats[role];
      if (!['receiving', 'releasing'].includes(phase) || !seat?.receiver ||
          active.publication.id !== publication || !active.publication.verify(role, seat.receiver, proof)) return false;
      if (action === 'lost') {
        reset('unavailable');
        return true;
      }
      if (phase === 'releasing') return action === 'ready' && seat.status === 'ready';
      if (action !== 'ready') return false;
      seat.status = 'ready';
      if (bothCurrent() && roles.every(role => seats[role].status === 'ready')) release(active);
      return true;
    },
    async close() {
      if (active) reset();
      const old = retiring;
      await old?.cleanup;
      if (old && !old.publication.resourcesClosed()) await old.publication.reconcileClose();
      return !old || old.publication.resourcesClosed();
    },
  };
}
