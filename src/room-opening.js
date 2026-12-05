import { randomUUID } from 'node:crypto';

const roles = ['host', 'guest'];

// Mutate room authority synchronously. Native outcomes return against the exact
// publication reserved before calling the adapter.
export function createRoomOpening(id, { media, room, source, seatCurrent, guestEligible }) {
  let revision = randomUUID();
  let attempt;
  let unsupportedAttempt;
  let seats = {};
  let phase = 'waiting';
  let failure;
  let active;
  let retiring;

  function retireOpening(reason) {
    const old = active;
    active = undefined;
    phase = 'waiting';
    failure = reason;
    if (!old?.publication) {
      if (retiring) retiring.reason = reason;
      return;
    }
    retiring = old;
    old.reason = reason;
    settleRetirement(old, () => old.publication.retire());
  }

  function reset(reason) {
    seats = {};
    revision = randomUUID();
    retireOpening(reason);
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
    return guestEligible() && roles.every(role => seats[role] && seatCurrent(role, seats[role]));
  }

  function publicationFailed(opening, reason) {
    if (active !== opening) return;
    if (reason?.code === 'unsupported-source') {
      unsupportedAttempt = attempt;
      retireOpening();
      return;
    }
    const expired = reason === 'window' || reason?.code === 'rtc-neutral-window-expired';
    const canRearm = expired && phase === 'receiving' && !opening.dispatched &&
      bothCurrent() && roles.some(role => opening.receivers[role]?.permissionPending) &&
      roles.every(role => {
        const receiver = opening.receivers[role];
        return receiver?.binding && receiver.seat === seats[role] && (receiver.ready || receiver.permissionPending);
      });
    retireOpening(canRearm ? 'window' : 'unavailable');
  }

  function refresh() {
    const current = room();
    if (phase === 'playing') {
      // Ordinary presence changes leave a healthy publication running.
      if (!guestEligible()) reset('revoked');
      return;
    }
    if (current?.status === 'ready' && media.supportsDuration?.(current.duration) === false) {
      unsupportedAttempt = current.attempt;
    }
    const obsolete = roles.filter(role => seats[role] && !seatCurrent(role, seats[role]));
    if (current?.attempt !== attempt || obsolete.length) {
      for (const role of obsolete) delete seats[role];
      revision = randomUUID();
      attempt = current?.attempt;
      retireOpening(obsolete.length ? 'seat-changed' : undefined);
    } else if (phase !== 'waiting' && current?.status !== 'ready') {
      retireOpening();
    }
    const old = retiring;
    if (old && !old.cleanup) settleRetirement(old, () => old.publication.reconcileClose());
  }

  function prepare() {
    if (phase !== 'waiting' || retiring || unsupportedAttempt === attempt || failure === 'unavailable' ||
        !bothCurrent()) return;
    const admitted = source(attempt);
    if (!admitted) return;
    phase = 'preparing';
    failure = undefined;
    const opening = active = { receivers: {} };
    const current = () => {
      if (active !== opening) return false;
      if (phase === 'playing') return true;
      const currentRoom = room();
      return currentRoom?.attempt === attempt && currentRoom.status === 'ready' && bothCurrent();
    };
    const lost = reason => publicationFailed(opening, reason);
    try {
      opening.publication = media.prepare({ roomId: id, attempt, revision, source: admitted, isCurrent: current,
        onLoss: reason => queueMicrotask(() => lost(reason)) });
      void opening.publication.prepared.then(() => {
        if (active !== opening) return;
        if (current()) phase = 'receiving';
        else refresh();
      }, lost);
    } catch (error) {
      lost(error);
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
      else publicationFailed(opening);
    }, () => publicationFailed(opening));
  }

  function receiverFor(role, seat) {
    const opening = active;
    if (opening.receivers[role]?.seat === seat) return opening.receivers[role];
    const slot = opening.receivers[role] = { seat };
    const current = () => active === opening && opening.receivers[role] === slot &&
      seatCurrent(role, seat) && (phase === 'playing' || bothCurrent());
    function commit(binding) {
      if (current()) slot.binding = binding;
    }
    function refused(error) {
      if (!current()) return;
      if (phase === 'playing') delete opening.receivers[role];
      else publicationFailed(opening, error);
    }
    try {
      const binding = opening.publication.bind(role, current);
      if (binding?.then) void binding.then(commit, refused);
      else commit(binding);
    } catch (error) {
      refused(error);
    }
    return slot;
  }

  function project(role, binding, includeReceiver) {
    const owns = binding && seatCurrent(role, binding);
    const canAttach = owns && (phase === 'playing' ||
      phase === 'receiving' && seats[role] === binding && bothCurrent());
    const slot = canAttach && includeReceiver ? receiverFor(role, binding) : active?.receivers[role];
    const receiver = active && canAttach && includeReceiver && slot?.seat === binding ? slot.binding : undefined;
    return {
      revision, phase, failure, unsupportedSource: attempt !== undefined && unsupportedAttempt === attempt, retiring: Boolean(retiring),
      publication: active?.publication.id,
      canCancel: role === 'host' && phase !== 'playing' && !active?.dispatched && !retiring?.dispatched &&
        roles.some(role => seats[role]),
      seats: Object.fromEntries(roles.map(role => [role,
        active?.receivers[role]?.ready ? 'ready' : seats[role] ? 'confirmed' : 'idle'])),
      ...(receiver && { receiver }),
      ...(owns && phase === 'playing' && slot?.seat === binding && slot.binding && { receiving: true }),
    };
  }

  return {
    refresh,
    observe(role, binding, includeReceiver = true) {
      refresh();
      if (binding) prepare();
      return project(role, binding, includeReceiver);
    },
    command(role, binding, { action, revision: expected, publication, proof }) {
      refresh();
      if (expected !== revision || phase === 'playing' || !seatCurrent(role, binding)) return false;
      if (action === 'cancel') {
        if (role !== 'host' || active?.dispatched || retiring?.dispatched) return false;
        reset('cancelled');
        return true;
      }
      if (retiring) return false;
      if (action === 'confirm') {
        if (room()?.status === 'failed' || unsupportedAttempt === attempt) return false;
        seats[role] ??= binding;
        failure = undefined;
        prepare();
        return true;
      }
      const receiver = active?.receivers[role];
      const withdrawal = action === 'lost';
      if (!['receiving', 'releasing'].includes(phase) || !receiver || seats[role] !== binding ||
          active.publication.id !== publication ||
          !active.publication.verify(role, receiver.binding, proof, withdrawal)) return false;
      if (withdrawal) {
        publicationFailed(active);
        return true;
      }
      if (action === 'permission-pending') {
        if (phase !== 'receiving' || receiver.ready) return false;
        receiver.permissionPending = true;
        return true;
      }
      if (phase === 'releasing') return action === 'ready' && receiver.ready;
      if (action !== 'ready') return false;
      receiver.permissionPending = false;
      receiver.ready = true;
      if (bothCurrent() && roles.every(role => active.receivers[role]?.ready)) release(active);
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
