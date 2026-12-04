import { randomUUID } from 'node:crypto';
import { openingSourceIdentity } from './opening-native.js';
import { openingTarget } from './opening-reader-frame.js';

const roles = ['host', 'visitor'];
export const openingWindowMs = 5_000;
const readyLeaseMs = 4_000;
const retiredOpenings = new WeakMap();
export const firstOpeningOrigin = Object.freeze({ frame: 0, sample: 0 });

export function createRtcSuccessor(previous, scope, target, options) {
  const retired = retiredOpenings.get(previous);
  if (!retired || retired.scope !== scope || target === undefined && !retired.retry) {
    throw new Error('Exact predecessor retirement required');
  }
  // A return to the first origin uses the ordinary reader startup path.
  const seekTarget = target === firstOpeningOrigin || target === undefined ? undefined : openingTarget(target);
  const successor = rtcOpening(options, { retired, target: seekTarget });
  retiredOpenings.delete(previous);
  return successor;
}

export function createRtcOpening(options) {
  return rtcOpening(options);
}

function rtcOpening({ room, epoch, version, host, visitor = null, adapter, clock, currentRoom, source, currentSource, published = false, onRelease, onRetire }, successor) {
  const retired = successor?.retired;
  const admittedSource = () => currentSource ? currentSource() : openingSourceIdentity(source);
  const exactSource = identity => published ? admittedSource() === identity : openingSourceIdentity(source) === identity;
  if (retired && (room.id !== retired.scope.roomId || room.attempt !== retired.scope.attempt ||
      epoch !== retired.scope.epoch || !Number.isSafeInteger(version) || version <= retired.scope.version ||
      source !== retired.source || !exactSource(retired.identity))) {
    throw new Error('Successor does not match the retired room timeline');
  }
  const target = successor?.target;
  const scope = Object.freeze({ roomId: room.id, attempt: room.attempt, epoch, version, generation: randomUUID() });
  const stop = new AbortController();
  // The room owns page identities. Bindings and Ready belong only to this generation.
  const seats = { host: { ...host }, visitor: visitor && { ...visitor } };
  let readyToBind = false;
  let phase = 'waiting';
  let publisher;
  let preparedSource;
  let cutoff = Infinity;
  let timer;
  let cleanup;
  let retirementSettled = false;
  let exactClose = false;
  let sourceEntered = false;

  const matches = value => value && Object.keys(scope).every(key => value[key] === scope[key]);
  function retainsAuthority() {
    const current = currentRoom();
    return current?.attempt === scope.attempt &&
      (current.status !== 'ready' ? !current.mediaPublic && !preparedSource : sourceStillMatches()) &&
      roles.every(role => !seats[role] || seats[role].isAdmitted());
  }

  function isCurrent() {
    return !stop.signal.aborted && clock() < cutoff && publisher?.credentialsCurrent?.() !== false && retainsAuthority();
  }

  function retire(reason) {
    if (stop.signal.aborted) return cleanup;
    stop.abort();
    clearTimeout(timer);
    const uncertain = phase === 'releasing';
    const neverReleased = phase === 'waiting';
    const retry = reason === 'readiness-expired' && !sourceEntered && !target &&
      Boolean(preparedSource) && retainsAuthority();
    phase = publisher ? 'unconfirmed' : 'stopped';
    onRetire?.(opening, retry);
    if (!publisher) {
      exactClose = true;
      if (retired) retiredOpenings.set(opening, { scope, source, identity: retired.identity });
      return;
    }
    // An entered release without a receipt stays unconfirmed after local cleanup.
    cleanup = Promise.resolve().then(() => publisher.retire(scope)).then(confirmed => {
      if (confirmed === true || !uncertain && confirmed !== false) phase = 'stopped';
      const receipt = publisher.snapshot?.();
      exactClose = confirmed === true && ['exact-retire', 'no-publisher'].includes(receipt?.cleanup);
      const exactSpent = receipt?.cleanup === 'exact-retire' && receipt.spent === true;
      const exactUnusedSuccessor = (retry || retired && neverReleased) && receipt?.spent === false &&
        ['exact-retire', 'no-publisher'].includes(receipt.cleanup);
      if (confirmed === true && (exactSpent || exactUnusedSuccessor)) {
        retiredOpenings.set(opening, { scope, source, identity: preparedSource, retry });
      }
    }, () => {}).finally(() => { retirementSettled = true; });
    return cleanup;
  }

  function readyIsFresh(role, now) {
    const readyAt = seats[role]?.readyAt;
    return readyAt != null && now - readyAt < readyLeaseMs;
  }

  function sourceStillMatches() {
    const current = currentRoom();
    if (current?.attempt !== scope.attempt) return false;
    const expected = preparedSource ?? retired?.identity ?? admittedSource();
    if (current.status !== 'ready') return !current.mediaPublic && !expected;
    return Boolean(Boolean(current.mediaPublic) === published && expected && admittedSource() === expected &&
      (published ? publisher?.ownedSnapshotMatches() !== false : exactSource(expected)));
  }

  function startPublisher() {
    preparedSource = admittedSource();
    if (!preparedSource || !sourceStillMatches()) throw new Error('The admitted RTC source is unavailable');
    cutoff = clock() + openingWindowMs;
    timer = setTimeout(() => retire('readiness-expired'), openingWindowMs);
    timer.unref();
    // A native adapter can privately prime the reader before Ready. Its writer
    // receives only a predicate that cannot authorize source until Release.
    let lost = false;
    const onLoss = () => {
      lost = true;
      if (publisher) retire();
    };
    publisher = adapter.prepare(scope, stop.signal, {
      source, identity: preparedSource, duration: currentRoom().duration,
      expiresAt: cutoff, isCurrent, onLoss, ...(target && { target }),
    });
    if (lost) {
      retire();
      return;
    }
    if (!publisher.prepared?.then) throw new Error('RTC preparation must be observable');
    void publisher.prepared.then(() => { if (isCurrent()) readyToBind = true; }, retire);
  }

  function attemptRelease() {
    if (!roles.every(role => seats[role]?.readyAt != null)) return;
    phase = 'releasing';
    const expiresAt = Math.min(cutoff, ...roles.map(role => seats[role].readyAt + readyLeaseMs));
    const canReleaseAt = now => phase === 'releasing' && !stop.signal.aborted && now < expiresAt &&
      publisher.credentialsCurrent?.() !== false && retainsAuthority();
    const isAdmittedToSend = () => canReleaseAt(clock());
    const origin = target ?? firstOpeningOrigin;
    Promise.resolve().then(() => {
      const now = clock();
      if (!canReleaseAt(now)) {
        if (now >= expiresAt) retire('readiness-expired');
        return;
      }
      sourceEntered = true;
      return publisher.release({ source, scope, origin, expiresAt, isCurrent: isAdmittedToSend, signal: stop.signal });
    }).then(receipt => {
      if (!isAdmittedToSend() || !matches(receipt?.scope) ||
          receipt.sample !== origin.sample || (target ? receipt.pts !== target.pts : receipt.frame !== 0)) {
        retire();
        return;
      }
      clearTimeout(timer);
      cutoff = Infinity;
      phase = 'released';
      onRelease?.(opening, origin);
    }).catch(retire);
  }

  function snapshot(role, ownsSeat, now = clock(), binding) {
    const active = !stop.signal.aborted && now < cutoff;
    return {
      scope, phase, ...(target && { target }),
      ...(publisher?.snapshot?.() ?? {}),
      canStop: active && role === 'host' && ownsSeat,
      blocked: active && phase === 'waiting' ? roles.filter(role => seats[role]?.blocked) : [],
      ready: Object.fromEntries(roles.map(role => [role, active &&
        (phase === 'released' ? seats[role]?.readyAt != null : readyIsFresh(role, now))])),
      ...(active && binding && { binding }),
    };
  }

  const resourcesClosed = () => phase === 'stopped' || publisher?.resourcesClosed();

  const opening = {
    scope,
    retire,
    released: () => phase === 'released',
    supportsPlaybackControl: () => publisher?.supportsPlaybackControl?.() === true,
    control(op, target) {
      const canControl = () => phase === 'released' && isCurrent();
      return publisher.control(op, target, canControl);
    },
    resourcesClosed,
    canReplace: () => exactClose && resourcesClosed(),
    reconcileClose() {
      if (!retirementSettled) return retire();
      if (!resourcesClosed()) return publisher.reconcileClose(scope);
    },
    rebindUnpreparedSeat(role, next) {
      if (phase !== 'waiting' || preparedSource || publisher || stop.signal.aborted) return false;
      seats[role] = { ...next };
      return true;
    },
    rebindReleasedSeat(role, next) {
      if (phase !== 'released' || !isCurrent()) return false;
      seats[role] = { ...next, readyAt: seats[role].readyAt };
      return true;
    },
    snapshot,
    canSucceed: () => retiredOpenings.has(opening),
    sourceStillMatches,
    update(command, identity, isAdmitted) {
      const { role, action, playerId } = command;
      const seat = seats[role];
      const ownsSeat = !seat || (seat.identity === identity && seat.playerId === playerId);
      const response = (conflict = false, now) => ({
        conflict, state: snapshot(role, ownsSeat, now),
      });

      if (!ownsSeat) return response(true);
      if (!isCurrent()) {
        retire(clock() >= cutoff ? 'readiness-expired' : undefined);
        return response(action !== 'observe');
      }
      if (role === 'host' && action === 'pause' && matches(command.scope)) {
        retire();
        return response();
      }
      if (action === 'unavailable' && command.reason === 'connection' && seat?.binding && matches(command.scope)) {
        if (phase === 'released') {
          if (typeof command.receiverId !== 'string' || command.receiverId !== seat.binding.receiverId) return response(true);
          delete seat.binding;
          return response();
        }
        retire();
        // Revocation is synchronous. The checkpoint runs before the queued owner teardown.
        try { adapter.receiverLoss?.(role, scope); } catch { /* Receipt storage cannot prevent cleanup. */ }
        return response();
      }
      if (action === 'observe') {
        if (!publisher && currentRoom()?.status !== 'ready') return response();
        try {
          if (!publisher) startPublisher();
          if (!isCurrent() || !readyToBind) return response();
          const current = seat ?? { identity, playerId, isAdmitted };
          const binding = current.binding ?? publisher.bind(role);
          const admitted = seats[role] === seat && current.isAdmitted() &&
            publisher.credentialsCurrent?.() !== false && retainsAuthority();
          // The final sample governs both publication and the exposed projection.
          const now = clock();
          if (!admitted || stop.signal.aborted || now >= cutoff) {
            retire(now >= cutoff ? 'readiness-expired' : undefined);
            return response(false, now);
          }
          seats[role] ??= current;
          current.binding ??= binding;
          return { conflict: false, state: snapshot(role, ownsSeat, now, binding) };
        } catch {
          retire();
          return response(true);
        }
      }
      if (phase !== 'waiting' || !matches(command.scope) || !seat?.binding || seat.readyAt != null) {
        return response(true);
      }
      if (action === 'blocked') {
        seat.blocked = true;
        return response();
      }
      if (action !== 'ready' || command.position !== 0 || publisher.verify(role, seat.binding, command.proof) !== true) {
        return response(true);
      }
      if (!isCurrent()) {
        retire(clock() >= cutoff ? 'readiness-expired' : undefined);
        return response(true);
      }
      const now = clock();
      if (now >= cutoff || roles.some(role => seats[role]?.readyAt != null && !readyIsFresh(role, now))) {
        retire('readiness-expired');
        return response(true);
      }
      seat.readyAt = now;
      seat.blocked = false;
      publisher.ready?.(role, roles.some(other => seats[other]?.readyAt == null));
      attemptRelease();
      return response();
    },
  };
  return opening;
}
