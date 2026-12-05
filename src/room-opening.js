import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const emptyRoomMs = 60_000;
const resumeWindowMs = 24 * 60 * 60_000;

function scheduleDeadline(callback, delay) {
  const timer = setTimeout(callback, delay).unref();
  return () => clearTimeout(timer);
}

const roles = ['host', 'guest'];
const terminalReconciliationDelays = [100, 250, 500];
export const hostPlaybackActions = ['pause', 'play', 'seek', 'end'];

// Mutate room authority synchronously. Native outcomes return against the exact
// publication reserved before calling the adapter.
export function createRoomOpening(id, {
  media, room, source, seatCurrent, guestEligible, saveTerminal,
  now = Date.now, monotonic = () => performance.now(), schedule = scheduleDeadline,
  emptySince = () => Infinity, parkedRoom, saveParked, clearParked,
}) {
  let revision = randomUUID();
  let attempt;
  let unsupportedAttempt;
  let seats = {};
  let phase = 'waiting';
  let failure;
  let active;
  let retiring;
  let terminal = room()?.playbackTerminal;
  let controlRevision = randomUUID();
  let position = 0;
  let parked = parkedRoom;
  let resuming = false;
  let emptyTimer;
  let pending;
  let lastSeek;
  let unconfirmedSeek = false;
  let controlFailure;
  const accepted = new Map();
  let acceptedEnd;
  const released = () => phase === 'playing' || phase === 'paused';

  function controls(opening) {
    // RTC Media opts a specific Publication in only when it owns both a
    // dispatch/receipt interface and a qualified natural completion receipt.
    // The adapter reports source positions in seconds and returns the exact
    // operation object only after correlating the native response. Natural
    // completion also identifies the applied seek that owns the drained
    // timeline, or leaves it unset for the original timeline.
    const adapter = opening?.publication?.controls;
    if (typeof adapter?.execute === 'function' && typeof adapter.completion?.then === 'function') return adapter;
  }

  const expired = () => parked && now() >= parked.stoppedAt + resumeWindowMs;

  function watchAbsence() {
    const opening = active;
    if (!released()) return;
    const deadline = emptySince() + emptyRoomMs;
    if (!Number.isFinite(deadline)) return;
    if (monotonic() >= deadline) {
      revision = randomUUID();
      controlRevision = randomUUID();
      seats = {};
      accepted.clear();
      retireOpening(undefined, true);
    } else if (emptyTimer?.deadline !== deadline) {
      emptyTimer?.cancel();
      const timer = { deadline };
      emptyTimer = timer;
      timer.cancel = schedule(() => {
        if (emptyTimer !== timer || active !== opening) return;
        emptyTimer = undefined;
        refresh();
      }, deadline - monotonic());
    }
  }

  function retireOpening(reason, park = false) {
    emptyTimer?.cancel();
    emptyTimer = undefined;
    const old = active;
    active = undefined;
    if (!park) pending = undefined;
    phase = 'waiting';
    failure = reason;
    if (!old?.publication) {
      if (retiring) retiring.reason = reason;
      return;
    }
    retiring = old;
    old.reason = reason;
    old.parking = park;
    const stop = async () => {
      if (park) await old.controlSettled;
      return old.publication.retire(park && !terminal);
    };
    settleRetirement(old, stop, Boolean(terminal) || park);
  }

  function reset(reason) {
    seats = {};
    revision = randomUUID();
    controlRevision = randomUUID();
    controlFailure = undefined;
    lastSeek = undefined;
    unconfirmedSeek = false;
    position = 0;
    resuming = false;
    accepted.clear();
    retireOpening(reason);
  }

  function terminate(outcome) {
    terminal = outcome;
    parked = undefined;
    accepted.clear();
    lastSeek = undefined;
    retireOpening();
    saveTerminal(outcome);
  }

  function settleRetirement(opening, check, reconcile = false) {
    const confirm = operation => Promise.resolve().then(operation).catch(() => false);
    opening.cleanup = (async () => {
      const exactStop = result => opening.parking && result?.publication === opening.publication.id &&
        Number.isFinite(result.position) && result.position >= 0 && result.position < room()?.duration;
      const closed = result => result === true || exactStop(result);
      let result = await confirm(check);
      if (reconcile) {
        for (const interval of terminalReconciliationDelays) {
          if (closed(result) || retiring !== opening) break;
          await delay(interval);
          result = await confirm(() => opening.publication.reconcileClose(opening.parking));
        }
      }
      if (retiring !== opening) return;
      const exact = closed(result);
      if (exact && opening.parking && !terminal) {
        if (exactStop(result)) {
          const stoppedAt = result.stoppedAt ?? now();
          saveParked(result.position, stoppedAt);
          parked = { position: result.position, stoppedAt };
        } else {
          terminate('failed');
        }
      }
      if (exact) {
        retiring = undefined;
        failure = opening.reason;
        pending = undefined;
      } else failure = 'cleanup';
      if (terminal === 'ending' || (terminal === 'end-unconfirmed' && exact === true)) {
        terminal = exact === true ? 'ended' : 'end-unconfirmed';
        saveTerminal(terminal);
      }
    })().finally(() => { opening.cleanup = undefined; });
  }

  function bothCurrent() {
    return guestEligible() && roles.every(role => seats[role] && seatCurrent(role, seats[role]));
  }

  function publicationFailed(opening, reason) {
    if (active !== opening) return;
    if (opening.resume && opening.dispatched || released() && controls(opening)) return terminate('failed');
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
    if (terminal) return;
    const current = room();
    if (resuming && (expired() || !guestEligible() || !seatCurrent('host', seats.host))) {
      reset();
    }
    const old = retiring;
    if (old && !old.cleanup) settleRetirement(old, () => old.publication.reconcileClose(old.parking));
    if (released()) {
      // Ordinary presence changes leave a healthy publication running.
      if (!guestEligible()) reset('revoked');
      else watchAbsence();
      return;
    }
    if (current?.status === 'ready' && media.supportsDuration?.(current.duration) === false) {
      unsupportedAttempt = current.attempt;
    }
    const obsolete = roles.filter(role => seats[role] && !seatCurrent(role, seats[role]));
    if (current?.attempt !== attempt || obsolete.length) {
      if (active?.resume && active.dispatched) return terminate('failed');
      for (const role of obsolete) delete seats[role];
      revision = randomUUID();
      attempt = current?.attempt;
      retireOpening(obsolete.length ? 'seat-changed' : undefined);
    } else if (phase !== 'waiting' && current?.status !== 'ready') {
      retireOpening();
    }
  }

  function prepare() {
    if (terminal || parked && (!resuming || expired()) || phase !== 'waiting' || retiring || unsupportedAttempt === attempt || failure === 'unavailable' ||
        !bothCurrent()) return;
    const admitted = source(attempt);
    if (!admitted) return;
    phase = 'preparing';
    failure = undefined;
    const opening = active = { receivers: {}, resume: resuming, startPosition: resuming ? parked.position : 0 };
    const current = () => {
      if (retiring === opening && opening.parking && !terminal) return true;
      if (active !== opening) return false;
      if (released()) return true;
      const currentRoom = room();
      return !expired() && currentRoom?.attempt === attempt && currentRoom.status === 'ready' && bothCurrent();
    };
    const lost = reason => publicationFailed(opening, reason);
    try {
      opening.publication = media.prepare({ roomId: id, attempt, revision, source: admitted, startPosition: opening.startPosition, isCurrent: current,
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
      return !expired() && currentRoom?.attempt === attempt && currentRoom.status === 'ready' && bothCurrent();
    };
    const dispatch = () => {
      if (!current()) return false;
      if (opening.resume) {
        // Dispatch can release real media even if the receipt is lost.
        clearParked();
        parked = undefined;
        resuming = false;
      }
      opening.dispatched = true;
      return true;
    };
    void Promise.resolve().then(() => current() && opening.publication.release(current, dispatch)).then(receipt => {
      if (active !== opening) return;
      if (receipt === true && current()) {
        phase = 'playing';
        position = opening.startPosition;
        watchAbsence();
        controls(opening)?.completion.then(result => {
          if (active !== opening && !(retiring === opening && opening.parking && !terminal)) return;
          if (result?.outcome === 'finished' && result.publication === opening.publication.id && result.seek === lastSeek &&
              !(controlFailure === 'unconfirmed' && unconfirmedSeek) &&
              Number.isFinite(result.position) && result.position >= position) terminate('finished');
          else publicationFailed(opening);
        }, () => publicationFailed(opening));
      } else publicationFailed(opening);
    }, () => publicationFailed(opening));
  }

  function receiverFor(role, seat) {
    const opening = active;
    if (opening.receivers[role]?.seat === seat) return opening.receivers[role];
    const slot = opening.receivers[role] = { seat };
    const current = () => active === opening && opening.receivers[role] === slot &&
      seatCurrent(role, seat) && (released() || bothCurrent());
    function commit(binding) {
      if (current()) slot.binding = binding;
    }
    function refused(error) {
      if (!current()) return;
      if (released()) delete opening.receivers[role];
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
    const canAttach = owns && (released() ||
      phase === 'receiving' && seats[role] === binding && bothCurrent());
    const slot = canAttach && includeReceiver ? receiverFor(role, binding) : active?.receivers[role];
    const receiver = active && canAttach && includeReceiver && slot?.seat === binding ? slot.binding : undefined;
    const parkedPhase = expired() ? 'expired' : parked && !resuming ? 'parked' : undefined;
    return {
      revision, phase: terminal ?? (retiring?.parking ? 'parking' : parkedPhase ?? phase), failure,
      ...(parked && parkedPhase !== 'expired' && !terminal && {
        savedPosition: parked.position,
        canResume: role === 'host' && owns === true && parkedPhase === 'parked' && !retiring && guestEligible(),
      }),
      unsupportedSource: attempt !== undefined && unsupportedAttempt === attempt,
      retiring: Boolean(retiring),
      publication: active?.publication.id,
      canCancel: role === 'host' && !terminal && !parkedPhase && !released() && !active?.dispatched && !retiring?.dispatched &&
        roles.some(role => seats[role]),
      seats: Object.fromEntries(roles.map(role => [role,
        active?.receivers[role]?.ready ? 'ready' : seats[role] ? 'confirmed' : 'idle'])),
      ...(receiver && { receiver }),
      ...(owns && released() && slot?.seat === binding && slot.binding && { receiving: true }),
      ...(released() && controls(active) && { control: {
        revision: controlRevision, position, pending: pending?.action, failure: controlFailure,
      } }),
    };
  }

  function control(role, binding, { action, commandId, publication, controlRevision: expected, position: target }) {
    if (role !== 'host' || !seatCurrent(role, binding)) return false;
    if (terminal) return action === 'end' && acceptedEnd?.commandId === commandId &&
      acceptedEnd.binding === binding && acceptedEnd.publication === publication && acceptedEnd.revision === expected;
    const prior = accepted.get(commandId);
    if (prior) return prior.binding === binding && prior.publication === publication &&
      prior.revision === expected && prior.action === action && prior.position === target;

    const opening = active;
    const adapter = controls(opening);
    if (!released() || !adapter || publication !== opening.publication.id || expected !== controlRevision ||
        (pending || controlFailure === 'unconfirmed') && action !== 'end' || action === 'pause' && phase !== 'playing' ||
        action === 'play' && phase !== 'paused') return false;
    if (action === 'seek' && (!Number.isFinite(target) || target < 0 || !(target < room()?.duration))) return false;

    controlRevision = randomUUID();
    controlFailure = undefined;
    if (action === 'end') {
      acceptedEnd = { commandId, binding, publication, revision: expected };
      terminate('ending');
      return true;
    }
    const playing = action === 'play' || action === 'seek' && phase === 'playing';
    const operation = Object.freeze({ roomId: id, binding, publication, revision: expected,
      commandId, action, position: target, playing });
    accepted.set(commandId, operation);
    pending = operation;
    // A refresh supersedes future commands from the old page. An accepted
    // operation belongs to this Publication until a terminal transition.
    const current = () => pending === operation && !terminal &&
      (active === opening || retiring === opening && opening.parking);
    function unconfirmed() {
      pending = undefined;
      controlFailure = 'unconfirmed';
      unconfirmedSeek = action === 'seek';
    }
    opening.controlSettled = Promise.resolve().then(() => current() && adapter.execute(operation, current)).then(result => {
      if (!current()) return;
      if (result?.operation !== operation) return unconfirmed();
      pending = undefined;
      if (result.outcome === 'refused') {
        controlFailure = 'refused';
      } else if (result.outcome === 'failed') {
        publicationFailed(opening);
      } else if (result.outcome === 'applied' && result.playing === playing &&
          Number.isFinite(result.position) && result.position >= 0 && result.position < room()?.duration) {
        position = result.position;
        if (active === opening) phase = playing ? 'playing' : 'paused';
        if (action === 'seek') {
          lastSeek = operation;
          adapter.acknowledgeSeek?.(operation);
        }
      } else unconfirmed();
    }, () => {
      if (current()) unconfirmed();
    });
    return true;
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
      if (terminal || expired() || expected !== revision || !seatCurrent(role, binding)) return false;
      if (action === 'resume') {
        if (role !== 'host' || !parked || resuming || retiring || !guestEligible()) return false;
        resuming = true;
        revision = randomUUID();
        seats = { host: binding };
        prepare();
        return true;
      }
      if (parked && !resuming) return false;
      if (released()) {
        const slot = active.receivers[role];
        if (action !== 'lost' || active.publication.id !== publication || slot?.seat !== binding ||
            !slot.binding || !active.publication.verify(role, slot.binding, proof, true)) return false;
        delete active.receivers[role];
        return true;
      }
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
    control(role, binding, command) {
      refresh();
      return control(role, binding, command);
    },
    async close() {
      if (active) reset();
      await retiring?.cleanup;
      const old = retiring;
      if (old && !old.publication.resourcesClosed()) {
        settleRetirement(old, () => old.publication.reconcileClose(old.parking));
        await old.cleanup;
      }
      return !retiring || retiring.publication.resourcesClosed();
    },
  };
}
