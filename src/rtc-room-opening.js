import { randomUUID } from 'node:crypto';
import { createRtcOpening, createRtcSuccessor, firstOpeningOrigin } from './rtc-opening.js';
import { openingTarget } from './opening-reader-frame.js';

export function createRtcRoomOpening(options) {
  const { host, adapter } = options;
  let room = options.room;
  const epoch = randomUUID();
  const seats = { host, visitor: null };
  const obsoletePages = { host: new Set(), visitor: new Set() };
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
  let pendingControl;
  let unconfirmedControl;

  function openingOptions(exactAdapter) {
    const attempt = room.attempt;
    return {
      ...options, adapter: exactAdapter, host: seats.host, visitor: seats.visitor,
      room,
      currentSource: options.currentSource && (() => options.currentSource(attempt)),
      epoch,
      version,
      onRelease(opening, origin) {
        if (active === opening) target ??= origin;
      },
      onRetire(opening, retry) {
        if (active === opening) {
          active = undefined;
          previous = opening;
          retryOpening = retry;
          version++;
        }
      },
    };
  }

  active = createRtcOpening(openingOptions(adapter));

  function advance() {
    version++;
    if (active) {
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
    const released = active?.released() === true;
    const playbackAvailable = !released || active.supportsPlaybackControl() &&
      pendingControl?.opening !== active && unconfirmedControl !== active;
    return {
      conflict: conflict || snapshot?.conflict === true,
      state: {
        ...state, phase: awaitingStart ? 'stopped' : state.phase, recovery: true, version, target: target ?? null,
        position: null, wantsPlay,
        canStop: currentHost && playbackAvailable && wantsPlay,
        canSeek: Boolean(currentHost && playbackAvailable && !awaitingStart && !wantsPlay &&
          options.currentRoom()?.status === 'ready'),
        canPlay: Boolean(currentHost && playbackAvailable && !wantsPlay &&
          (released || awaitingStart || target && previous?.canSucceed())),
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

  function controlReleased(command, identity) {
    const { scope, action, playerId } = command;
    const response = conflict => project('host', seats.host.identity === identity && seats.host.playerId === playerId,
      undefined, conflict);
    const opening = active;
    if (!sameScope(opening.scope, scope) || command.version !== version || !opening.supportsPlaybackControl() ||
        pendingControl?.opening === opening || unconfirmedControl === opening ||
        action === 'pause' && !wantsPlay || action === 'play' && wantsPlay) return response(true);

    let seek;
    if (action === 'seek') {
      const { duration } = options.currentRoom();
      if (!Number.isFinite(duration) || command.position >= duration) return response(true);
      try {
        seek = command.position === 0 ? { pts: 0, sample: 0 } :
          openingTarget({ pts: command.position * 1_000_000, sample: command.position * 48_000 });
      } catch { return response(true); }
    }
    const ticket = pendingControl = { opening };
    hostCommandVersion = ++version;
    const op = action === 'play' ? 'resume' : action;
    const expectedPlaying = op === 'resume' || op === 'seek' && wantsPlay;
    return Promise.resolve().then(() => opening.control(op, seek)).then(result => {
      if (active !== opening || closed) return true;
      if (result?.event === 'control-refused') return true;
      if (result?.event !== 'controlled' || result.playing !== expectedPlaying || seek && result.pts !== seek.pts) {
        unconfirmedControl = opening;
        return true;
      }
      wantsPlay = result.playing;
      if (seek) target = seek.pts === 0 ? firstOpeningOrigin : seek;
      if (op === 'pause') lastPause = { scope, version: command.version };
      return false;
    }, () => {
      if (active === opening) unconfirmedControl = opening;
      return true;
    }).then(conflict => {
      if (pendingControl === ticket) pendingControl = undefined;
      return response(conflict);
    });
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
      if (closed || !currentRoom || obsoletePages[role].has(playerId)) return reject();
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
        obsoletePages[role].add(seat.playerId);
        seats[role] = { identity, playerId, isAdmitted, scope: lineage, claim };
        if (active?.rebindReleasedSeat(role, seats[role])) return acknowledge();
        // The new attempt has no receiver. Transfer just the admitted page.
        if ((awaitingStart || role === 'host' && sameScope(active?.scope, lineage)) &&
            active?.rebindUnpreparedSeat(role, seats[role])) {
          version++;
          return acknowledge();
        }
        if (active) advance();
        return acknowledge();
      }
      if (!ownsSeat && !(missingVisitor && action === 'observe')) return reject();
      if (['pause', 'seek', 'play'].includes(action)) {
        if (role !== 'host') return reject();
        if (active?.released()) return controlReleased(command, identity);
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
        advance();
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
