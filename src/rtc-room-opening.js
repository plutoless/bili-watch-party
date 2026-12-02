import { randomUUID } from 'node:crypto';
import { createRtcOpening, createRtcSuccessor } from './rtc-opening.js';
import { openingTarget } from './opening-reader-frame.js';

export function createRtcRoomOpening(options) {
  const { host, adapter } = options;
  let room = options.room;
  const epoch = randomUUID();
  const seats = { host, visitor: null };
  let version = 0;
  let hostCommandVersion = version;
  let lastPause;
  let target;
  let retryOpening = false;
  let wantsPlay = true;
  let closed = false;
  let attemptRevoked = false;
  let awaitingStart = false;
  let active;
  let previous;

  function openingOptions(exactAdapter) {
    const attempt = room.attempt;
    return {
      ...options, adapter: exactAdapter, host: seats.host, visitor: seats.visitor,
      room,
      currentSource: options.currentSource && (() => options.currentSource(attempt)),
      epoch,
      version,
      onRetire(opening, retry) {
        if (active === opening) {
          active = undefined;
          previous = opening;
          target = undefined;
          retryOpening = retry;
          version++;
        }
      },
    };
  }

  active = createRtcOpening(openingOptions(adapter));

  function advance(keepTarget = false) {
    version++;
    if (active) {
      if (!keepTarget && active.sourceEntered()) target = undefined;
      previous = active;
      active = undefined;
      void previous.retire();
    }
  }

  function sameScope(scope, candidate) {
    return scope && candidate && Object.keys(scope).every(key => scope[key] === candidate[key]);
  }

  function matchesScope(candidate) {
    return sameScope((active ?? previous)?.scope, candidate);
  }

  function pauseOpening(scope, viewVersion) {
    if (!Number.isInteger(viewVersion) || viewVersion < hostCommandVersion || viewVersion > version) return;
    const exact = [active, previous].find(opening => sameScope(opening?.scope, scope));
    if (exact?.sourceStillMatches()) return exact;
  }

  function project(role, ownsSeat, snapshot, conflict = false) {
    const opening = active ?? previous;
    const state = snapshot?.state ?? opening?.snapshot(role, ownsSeat) ?? { phase: 'waiting' };
    const currentHost = !closed && !attemptRevoked && ownsSeat && role === 'host' && opening?.sourceStillMatches();
    return {
      conflict: conflict || snapshot?.conflict === true,
      state: {
        ...state, phase: awaitingStart ? 'stopped' : state.phase, recovery: true, version, target: target ?? null,
        position: null, wantsPlay,
        canStop: currentHost && wantsPlay,
        canSeek: Boolean(currentHost && !awaitingStart && !wantsPlay && options.currentRoom()?.status === 'ready'),
        canPlay: Boolean(currentHost && !wantsPlay && (awaitingStart || target && previous?.canSucceed())),
        ...(currentHost && { hostControl: {
          version: hostCommandVersion, previousScope: previous?.scope, pause: lastPause,
        } }),
      },
    };
  }

  function trySuccessor() {
    if (active || (!target && !retryOpening) || !wantsPlay || !previous?.canSucceed() || !previous.sourceStillMatches()) return;
    // Factory creates an unused adapter. Only current observe may start its reader.
    const successor = adapter.successor({ roomId: room.id, attempt: room.attempt, epoch, version, target });
    active = createRtcSuccessor(previous, previous.scope, target, openingOptions(successor));
    retryOpening = false;
  }

  function retire() {
    if (!closed) {
      closed = true;
      wantsPlay = false;
      advance();
    }
    return previous?.retire();
  }

  function retireAttempt(attempt) {
    if (attempt !== room.attempt || attemptRevoked || closed) return;
    attemptRevoked = true;
    awaitingStart = wantsPlay = retryOpening = false;
    target = lastPause = undefined;
    advance();
    hostCommandVersion = version;
  }

  function replaceAttempt(current) {
    if (current?.status !== 'ready' || current.attempt <= room.attempt || !previous?.canReplace() ||
        !options.currentSource?.(current.attempt)) return false;
    const successor = adapter.successor({ roomId: room.id, attempt: current.attempt, epoch, version });
    room = current;
    active = createRtcOpening(openingOptions(successor));
    attemptRevoked = false;
    awaitingStart = true;
    return true;
  }

  return {
    retire,
    retireAttempt,
    reconcileClose() {
      return closed ? previous?.reconcileClose() : retire();
    },
    ownsHost: (identity, playerId) => !closed && seats.host.identity === identity && seats.host.playerId === playerId,
    resourcesClosed: () => !previous || previous.resourcesClosed(),
    update(command, identity, isAdmitted) {
      const { role, playerId, action, scope } = command;
      const seat = seats[role];
      const ownsSeat = seat?.identity === identity && seat.playerId === playerId;
      const missingVisitor = role === 'visitor' && !seat;
      const reject = () => project(role, ownsSeat, undefined, true);
      const currentRoom = options.currentRoom();
      if (closed || !currentRoom) return reject();
      if (currentRoom.attempt !== room.attempt) {
        retireAttempt(room.attempt);
        if (!['observe', 'recover'].includes(action) || !isAdmitted() ||
            (!ownsSeat && !missingVisitor && action !== 'recover') || !replaceAttempt(currentRoom)) return reject();
      }
      if (attemptRevoked) return reject();
      if (currentRoom.status === 'ready' && !(active ?? previous)?.sourceStillMatches()) {
        retireAttempt(room.attempt);
        return reject();
      }

      if (action === 'recover') {
        if (!seat || seat.identity !== identity || !isAdmitted()) return reject();
        const acknowledge = () => {
          const result = project(role, true);
          return { ...result, state: { ...result.state, recovered: true } };
        };
        if (ownsSeat) {
          const claim = seat.claim;
          return claim && claim.previousPlayerId === command.previousPlayerId &&
            sameScope(claim.scope, scope) ? acknowledge() : reject();
        }
        const lineage = matchesScope(scope) ? (active ?? previous).scope : seat.scope;
        if (command.previousPlayerId !== seat.playerId || !sameScope(lineage, scope)) return reject();
        const claim = { previousPlayerId: seat.playerId, scope: lineage };
        seats[role] = { identity, playerId, isAdmitted, scope: lineage, claim };
        if (role === 'host') lastPause = undefined;
        // The new attempt has no receiver. Transfer just the admitted page.
        if ((awaitingStart || role === 'host' && sameScope(active?.scope, lineage)) &&
            active?.rebindUnpreparedSeat(role, seats[role])) {
          version++;
          return acknowledge();
        }
        advance();
        return acknowledge();
      }
      if (!ownsSeat && !(missingVisitor && action === 'observe')) return reject();
      if (['pause', 'seek', 'play'].includes(action)) {
        if (role !== 'host') return reject();
        let acceptedPause;
        if (action === 'pause') {
          const viewVersion = command.version === undefined ? scope?.version : command.version;
          const exact = pauseOpening(scope, viewVersion);
          if (!wantsPlay || !exact) return reject();
          acceptedPause = { scope: exact.scope, version: viewVersion };
          wantsPlay = false;
        } else {
          if (!matchesScope(scope) || command.version !== version) return reject();
          if (awaitingStart) {
            if (action !== 'play' || !active.sourceStillMatches()) return reject();
            awaitingStart = false;
            wantsPlay = true;
            hostCommandVersion = ++version;
            return project(role, true);
          } else if (action === 'seek') {
            if (!Number.isFinite(currentRoom.duration) || command.position >= currentRoom.duration) return reject();
            try { target = openingTarget({ pts: command.position * 1_000_000, sample: command.position * 48_000 }); }
            catch { return reject(); }
          } else {
            if (wantsPlay || !target || !previous?.canSucceed()) return reject();
            wantsPlay = true;
          }
        }
        advance(action === 'seek');
        hostCommandVersion = version;
        lastPause = acceptedPause;
        return project(role, true);
      }
      if (action === 'observe') {
        if (awaitingStart && !isAdmitted()) return reject();
        if (missingVisitor) seats.visitor = { identity, playerId, isAdmitted };
        if (awaitingStart) {
          // The stopped playback scope may change before the page reloads.
          const recoverableScope = seats[role].scope ??= active.scope;
          const result = project(role, true);
          return { ...result, state: { ...result.state, recoverableScope } };
        }
        try { trySuccessor(); }
        catch { return reject(); }
        if (!active) return project(role, true);
      }
      if (!active) return reject();
      const result = active.update(command, identity, isAdmitted);
      if (result.state.binding || role === 'host' && action === 'observe' && !result.conflict && result.state.canStop) {
        seats[role].scope = result.state.scope;
      }
      return project(role, true, result);
    },
  };
}
