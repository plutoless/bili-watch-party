import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { openingWindowMs } from './opening-clock.js';
import { playbackError } from './playback-error.js';

const emptyRoomMs = 60_000;
export const resumeWindowMs = 24 * 60 * 60_000;
export function resumeDeadline(stoppedAt) {
  return stoppedAt + resumeWindowMs;
}

function scheduleDeadline(callback, delay) {
  const timer = setTimeout(callback, delay).unref();
  return () => clearTimeout(timer);
}

const preparationTimeouts = {
  source: '视频解码准备超时。', 'rtc-warmup': '播放连接预热超时。', 'receiver-readiness': '等待双方播放器就绪超时。',
  dispatch: '等待开播确认超时。',
};
const roles = ['host', 'guest'];
const terminalReconciliationDelays = [100, 250, 500];
export const playbackActions = ['pause', 'play', 'seek', 'end'];

// Mutate room authority synchronously. Native outcomes return against the exact
// publication reserved before calling the adapter.
export function createRoomOpening(id, {
  media, room, source, offerRepair, startRepair, interruptPlayback, seatCurrent, saveTerminal, claimPlaybackDispatch,
  now = Date.now, monotonic = () => performance.now(), schedule = scheduleDeadline,
  emptySince = () => Infinity, parkedRoom, saveParked, clearParked, holdSource, releaseSource,
}) {
  let revision = randomUUID();
  let attempt;
  let unsupportedAttempt;
  let seats = {};
  let visibility = {};
  let preparation, staging;
  let permission = {};
  function endPreparation() {
    staging?.stop.abort();
    staging = undefined;
    preparation?.cancel?.();
    preparation = undefined;
  }
  let phase = 'waiting';
  let failure;
  let error = room()?.playbackError;
  let active;
  let retiring;
  let terminal = room()?.playbackTerminal;
  let parked = parkedRoom;
  let resuming = false;
  let emptyTimer;
  let acceptedEnd;
  let acceptedRepair;
  let closed = false;
  const released = () => phase === 'playing' || phase === 'paused';

  function nextRevision(currentVisibility = {}) {
    revision = randomUUID();
    visibility = currentVisibility;
    endPreparation();
    permission = {};
  }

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

  const expired = () => parked && now() >= resumeDeadline(parked.stoppedAt);
  const unsupportedSource = () => attempt !== undefined && unsupportedAttempt === attempt;
  const parkedRoomPhase = () => expired() ? 'expired' : parked && !resuming ? 'parked' : undefined;

  function canResume(role, ownsSeat, parkedPhase) {
    return role === 'host' && ownsSeat === true && parkedPhase === 'parked' &&
      !terminal && !retiring && !unsupportedSource() && (!room()?.recoveryPlan ||
        room().recoveryPlan === 'original' || room().repair === 'complete');
  }

  function watchAbsence() {
    const opening = active;
    if (!released()) return;
    const deadline = emptySince() + emptyRoomMs;
    if (!Number.isFinite(deadline)) return;
    if (monotonic() >= deadline) {
      nextRevision();
      seats = {};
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
    phase = 'waiting';
    failure = reason;
    if (!old?.publication) {
      if (old?.sourceHold) releaseSource(old.sourceHold);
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
    void old.publication.retirementConfirmed?.then(result => commitRetirement(old, result));
    settleRetirement(old, stop, Boolean(terminal) || park);
  }

  function reset(reason) {
    seats = {};
    nextRevision();
    resuming = false;
    retireOpening(reason);
  }

  function terminate(outcome) {
    terminal = outcome;
    parked = undefined;
    retireOpening();
    saveTerminal(outcome, outcome === 'failed' ? error : undefined);
  }

  function usableStop(result) {
    return Number.isFinite(result.position) && result.position >= 0 && result.position < room()?.duration &&
      Number.isSafeInteger(result.stoppedAt) && result.stoppedAt >= 0;
  }

  function commitRetirement(opening, result) {
    if (closed || retiring !== opening) return true;
    if (result !== true && result?.publication !== opening.publication.id) return false;
    releaseSource?.(opening.sourceHold);
    if (opening.parking && !terminal) {
      if (usableStop(result)) {
        saveParked(result.position, result.stoppedAt);
        parked = { position: result.position, stoppedAt: result.stoppedAt };
      } else if (media.stage && interruptPlayback) {
        interrupt(opening, controls(opening)?.checkpoint?.());
      } else {
        terminate('failed');
      }
    }
    retiring = undefined;
    failure = opening.reason;
    if (!terminal && preparation) prepare();
    if (terminal === 'ending' || terminal === 'end-unconfirmed') {
      terminal = 'ended';
      saveTerminal(terminal);
    }
    return true;
  }

  function settleRetirement(opening, check, reconcile = false) {
    const confirm = operation => Promise.resolve().then(operation).catch(() => false);
    opening.cleanup = (async () => {
      if (commitRetirement(opening, await confirm(check))) return;
      if (reconcile) {
        for (const interval of terminalReconciliationDelays) {
          await delay(interval);
          if (retiring !== opening ||
              commitRetirement(opening, await confirm(() => opening.publication.reconcileClose(opening.parking)))) return;
        }
      }
      failure = 'cleanup';
      if (terminal === 'ending') {
        terminal = 'end-unconfirmed';
        saveTerminal(terminal);
      }
    })().finally(() => { opening.cleanup = undefined; });
  }

  function bothCurrent() {
    return roles.every(role => seats[role] && seatCurrent(role, seats[role]));
  }

  function interrupt(opening, result) {
    if (!interruptPlayback) return terminate('failed');
    const state = opening.control;
    const knownTimeline = !state.unconfirmedSeek && state.pending?.action !== 'seek';
    const currentReceipt = knownTimeline && result?.publication === opening.publication.id &&
      result.seek === state.lastSeek && Number.isFinite(result.position) &&
      result.position >= state.position && result.position < room().duration;
    const position = currentReceipt ? result.position : knownTimeline ? state.position : 0;
    const stoppedAt = now();
    interruptPlayback(opening.sourcePath, position, stoppedAt, currentReceipt && result.reason === 'decoder');
    reset();
    parked = { position, stoppedAt };
    error = undefined;
  }

  function publicationFailed(opening, reason) {
    if (active !== opening) return;
    const timeout = reason === 'window' || reason?.code === 'rtc-neutral-window-expired';
    if (!released() && opening.dispatched) {
      error = { code: 'dispatch-uncertain', message: '开播指令已发出，无法确认播放结果。', retryable: false };
      endPreparation();
      return terminate('failed');
    }
    if (released() && controls(opening)) {
      error = playbackError(reason);
      return interrupt(opening, controls(opening)?.checkpoint?.());
    }
    if (timeout && Object.keys(permission).length) {
      endPreparation();
      retireOpening();
      return;
    }
    if (reason?.code === 'rtc-connection-interrupted' && !opening.dispatched && preparation &&
        !preparation.retried && monotonic() < preparation.until && bothCurrent() && !Object.keys(permission).length) {
      preparation.retried = true;
      retireOpening('reconnecting');
      return;
    }
    if (phase === 'preparing' && !opening.resume && reason?.code === 'unsupported-source' &&
        reason.reason === 'delayed-aac') offerRepair?.(opening.sourcePath);
    error = timeout ? { code: 'opening-timeout', message: preparationTimeouts[opening.stage], stage: opening.stage, retryable: true } : playbackError(reason);
    if (!error.retryable) unsupportedAttempt = attempt;
    permission = {};
    endPreparation();
    retireOpening('unavailable');
  }

  function refresh() {
    if (terminal) return;
    if (preparation && monotonic() >= preparation.until) expirePreparation(preparation);
    const current = room();
    if (resuming && (expired() || !seatCurrent('host', seats.host))) {
      reset();
    }
    const old = retiring;
    if (old && !old.cleanup) settleRetirement(old, () => old.publication.reconcileClose(old.parking));
    if (released()) {
      // Ordinary presence changes leave a healthy publication running.
      watchAbsence();
      return;
    }
    if (current?.status === 'ready' && media.supportsDuration?.(current.duration) === false) {
      unsupportedAttempt = current.attempt;
      error = playbackError({ code: 'unsupported-source' });
    }
    const obsolete = roles.filter(role => seats[role] && !seatCurrent(role, seats[role]));
    if (current?.attempt !== attempt || obsolete.length) {
      if (active?.dispatched) return publicationFailed(active);
      for (const role of obsolete) {
        delete seats[role];
        delete visibility[role];
      }
      nextRevision(current?.attempt === attempt ? visibility : undefined);
      if (obsolete.length && !unsupportedSource()) error = undefined;
      attempt = current?.attempt;
      retireOpening(obsolete.length ? 'seat-changed' : undefined);
    } else if ((staging || phase !== 'waiting') && current?.status !== 'ready') {
      if (active?.dispatched) return publicationFailed(active);
      endPreparation();
      retireOpening();
    }
  }

  function expirePreparation(budget) {
    if (preparation !== budget) return;
    if (active) return publicationFailed(active, 'window');
    // Confirmed cleanup of a transient failure also consumes active time.
    endPreparation();
    retireOpening('unavailable');
    error = { code: 'opening-timeout', message: '等待播放连接恢复超时。', retryable: true };
  }

  function prepare(staged) {
    if (terminal || room()?.repair === 'offered' || room()?.status !== 'ready' || parked && (!resuming || expired()) || phase !== 'waiting' || unsupportedAttempt === attempt || error || failure === 'unavailable' ||
        !bothCurrent() || roles.some(role => permission[role] || visibility[role]?.hidden)) return;
    if (media.stage && !staged) {
      if (staging || retiring) return;
      const job = staging = { stop: new AbortController() };
      job.hold = holdSource?.();
      const release = () => {
        if (job.hold) releaseSource(job.hold);
        job.hold = undefined;
      };
      job.stop.signal.addEventListener('abort', release, { once: true });
      const failed = () => {
        if (staging !== job) return;
        endPreparation();
        failure = 'unavailable';
        error = { code: 'mac-preparation', message: '放映机取片失败，请房主重试。', retryable: true };
      };
      try {
        void media.stage({ roomId: id, attempt, revision, signal: job.stop.signal,
          source: () => source(attempt), changed: status => { if (staging === job) job.status = status; },
        }).then(result => {
          if (job !== staging) return;
          refresh();
          if (job !== staging) return;
          if (!bothCurrent() || expired() || room()?.status !== 'ready' || terminal) return endPreparation();
          staging = undefined;
          try { prepare(result); }
          finally {
            release();
            if (!active?.publication) job.stop.abort();
          }
        }, failed);
      } catch { failed(); }
      return;
    }
    if (!preparation) {
      const budget = preparation = { until: monotonic() + openingWindowMs, retried: false };
      budget.cancel = schedule(() => expirePreparation(budget), openingWindowMs);
    } else if (monotonic() >= preparation.until) return expirePreparation(preparation);
    if (retiring) return;
    phase = 'preparing';
    failure = undefined;
    const startPosition = resuming ? parked.position : 0;
    const opening = active = {
      stage: 'source', receivers: {}, audienceFailures: new Set(), resume: resuming,
      control: { revision: randomUUID(), position: startPosition, accepted: new Map() },
    };
    const current = () => {
      if (retiring === opening && opening.parking && !terminal) return true;
      if (active !== opening) return false;
      if (released()) return true;
      const currentRoom = room();
      return !expired() && currentRoom?.attempt === attempt && currentRoom.status === 'ready' && bothCurrent();
    };
    const lost = reason => publicationFailed(opening, reason);
    // Restoring may outlive the seats or the original Resume window.
    // Reserve the reader only at the synchronous transfer to the publisher.
    function publish(admitted) {
      if (!current()) {
        if (active === opening) reset();
        return;
      }
      if (monotonic() >= preparation.until) return lost('window');
      if (!admitted) return lost();
      opening.sourcePath = admitted.reference ?? admitted.path;
      opening.sourceHold = holdSource?.();
      opening.publication = media.prepare({ roomId: id, attempt, revision, source: admitted, startPosition, remainingMs: preparation.until - monotonic(), isCurrent: current,
        onStage: stage => { if (active === opening && phase !== 'releasing' && !released()) opening.stage = stage; },
        onLoss: reason => queueMicrotask(() => lost(reason)) });
      void opening.publication.prepared.then(() => {
        if (active !== opening) return;
        if (current()) phase = 'receiving';
        else refresh();
      }, lost);
    }
    try {
      const admitted = staged ?? source(attempt);
      if (admitted?.then) void admitted.then(publish).catch(lost);
      else publish(admitted);
    } catch (error) { lost(error); }
  }

  function release(opening) {
    phase = 'releasing';
    opening.stage = 'dispatch';
    const current = () => {
      if (active !== opening || phase !== 'releasing') return false;
      const currentRoom = room();
      return !expired() && currentRoom?.attempt === attempt && currentRoom.status === 'ready' && bothCurrent();
    };
    const dispatch = () => {
      // A dispatched release can start real playback even if its receipt is lost.
      if (opening.dispatched || !current() || monotonic() >= preparation.until || claimPlaybackDispatch?.() === false) return false;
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
        // Pictures advanced during a positioned opening inside an AAC gap.
        // Only adjust display interpolation after the complete pair receipt.
        opening.control.measuredAt = monotonic() - (opening.resume ? opening.publication.openingGapMs ?? 0 : 0);
        endPreparation();
        phase = 'playing';
        watchAbsence();
        controls(opening)?.completion.then(result => {
          if (active !== opening && !(retiring === opening && opening.parking && !terminal)) return;
          const control = opening.control;
          if (result?.outcome === 'finished' && result.publication === opening.publication.id &&
              result.seek === control.lastSeek && !control.unconfirmedSeek &&
              Number.isFinite(result.position) && result.position >= control.position) terminate('finished');
          else if (result?.outcome === 'failed' && active === opening && result.publication === opening.publication.id &&
              result.seek === control.lastSeek) interrupt(opening, result);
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
      if (released()) {
        opening.audienceFailures.add(role);
        delete opening.receivers[role];
      } else publicationFailed(opening, error);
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
    const control = active?.control;
    const parkedPhase = room()?.status === 'expired' ? 'expired' : parkedRoomPhase();
    return {
      ...(error && { error }),
      ...(staging?.status && { macWait: staging.status }),
      ...(active?.audienceFailures.size && { error: playbackError({ code: 'rtc-service' }),
        audienceFailures: [...active.audienceFailures], canRetryAudience: Boolean(owns && active.audienceFailures.has(role)) }),
      ...(active?.publication?.renewalFailed && { error: playbackError({ code: 'rtc-service' }),
        canRetryRenewal: role === 'host' && Boolean(owns) }),
      permissionSeats: Object.keys(permission),
      reconnecting: preparation?.retried === true || roles.some(seat => active?.receivers[seat]?.reconnecting),
      revision, phase: terminal ?? (retiring?.parking ? 'parking' : parkedPhase ?? phase), failure,
      ...(parked && parkedPhase !== 'expired' && !terminal && {
        savedPosition: parked.position,
        resumeUntil: resumeDeadline(parked.stoppedAt),
        canResume: canResume(role, owns, parkedPhase),
      }),
      canRepair: Boolean(role === 'host' && owns && !terminal && parkedPhase !== 'expired' && !retiring && ['offered', 'retry'].includes(room()?.repair) && !['checking','original'].includes(room()?.recoveryPlan)),
      canEndInterruption: Boolean(role === 'host' && owns && !terminal && !expired() && parked && room()?.recoveryPlan),
      unsupportedSource: unsupportedSource(),
      retiring: Boolean(retiring),
      publication: active?.publication?.id,
      canCancel: role === 'host' && !terminal && !parkedPhase && !released() && !active?.dispatched && !retiring?.dispatched &&
        roles.some(role => seats[role]),
      seats: Object.fromEntries(roles.map(role => [role,
        active?.receivers[role]?.ready ? 'ready' : seats[role] ? 'confirmed' : 'idle'])),
      ...(permission[role] && { permissionPublication: permission[role] }),
      ...(!released() && { hiddenSeats: roles.filter(role => visibility[role]?.hidden) }),
      ...(receiver && { receiver }),
      ...(owns && released() && slot?.seat === binding && slot.binding && { receiving: true }),
      // Display-only interpolation. Retirement and commands still use native receipts.
      ...(released() && !control.pending && control.failure !== 'unconfirmed' && {
        displayPosition: Math.min(room().duration, phase === 'playing'
          ? controls(active)?.displayPosition?.() ?? control.position + (monotonic() - control.measuredAt) / 1000
          : control.position),
      }),
      ...(released() && controls(active) && { control: {
        revision: control.revision, position: control.position, pending: control.pending?.action, failure: control.failure,
      } }),
    };
  }

  function control(role, binding, { action, commandId, publication, controlRevision: expected, position: target }) {
    if (!seatCurrent(role, binding) || (action === 'end' && role !== 'host')) return false;
    if (terminal) return action === 'end' && acceptedEnd?.commandId === commandId &&
      acceptedEnd.binding === binding && acceptedEnd.publication === publication && acceptedEnd.revision === expected;
    const opening = active;
    const adapter = controls(opening);
    if (!released() || !adapter || publication !== opening.publication.id) return false;
    const state = opening.control;
    const prior = state.accepted.get(commandId);
    if (prior) return prior.binding === binding && prior.revision === expected && prior.action === action && prior.position === target;

    if (expected !== state.revision || (state.pending || state.failure === 'unconfirmed') && action !== 'end' ||
        action === 'pause' && phase !== 'playing' ||
        action === 'play' && phase !== 'paused') return false;
    if (action === 'seek' && (!Number.isFinite(target) || target < 0 || !(target < room()?.duration))) return false;

    state.revision = randomUUID();
    state.failure = undefined;
    if (action === 'end') {
      acceptedEnd = { commandId, binding, publication, revision: expected };
      terminate('ending');
      return true;
    }
    const playing = action === 'play' || action === 'seek' && phase === 'playing';
    const operation = Object.freeze({ roomId: id, binding, publication, revision: expected,
      commandId, action, position: target, playing });
    state.accepted.set(commandId, operation);
    state.pending = operation;
    // A refresh supersedes future commands from the old page. An accepted
    // operation belongs to this Publication until a terminal transition.
    const current = () => state.pending === operation && !terminal &&
      (active === opening || retiring === opening && opening.parking);
    function unconfirmed() {
      state.pending = undefined;
      state.failure = 'unconfirmed';
      state.unconfirmedSeek = action === 'seek';
    }
    opening.controlSettled = Promise.resolve().then(() => current() && adapter.execute(operation, current)).then(result => {
      if (!current()) return;
      if (result?.operation !== operation) return unconfirmed();
      state.pending = undefined;
      if (result.outcome === 'refused') {
        state.failure = 'refused';
        if (action === 'seek' && playing && Number.isFinite(result.retained) &&
            result.retained >= 0 && result.retained < room()?.duration) {
          state.position = result.retained;
          state.measuredAt = monotonic();
        }
      } else if (result.outcome === 'failed') {
        state.unconfirmedSeek = action === 'seek';
        publicationFailed(opening);
      } else if (result.outcome === 'applied' && result.playing === playing &&
          Number.isFinite(result.position) && result.position >= 0 && result.position < room()?.duration) {
        state.position = result.position;
        state.measuredAt = monotonic();
        if (active === opening) phase = playing ? 'playing' : 'paused';
        if (action === 'seek') {
          state.lastSeek = operation;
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
    renew(role, seat, { revision: expected, publication, proof }) {
      refresh();
      const slot = active?.receivers[role];
      const current = () => released() && revision === expected && active?.publication?.id === publication &&
        active.receivers[role] === slot && slot?.seat === seat && seatCurrent(role, seat);
      if (!current() || !slot.binding || !active.publication.verify(role, slot.binding, proof)) return;
      return active.publication.renewAudience(role, slot.binding, current);
    },
    command(role, binding, { action, revision: expected, publication, proof, sequence = 0, hidden = false }) {
      refresh();
      if (role === 'host' && seatCurrent(role, binding) && parked && !expired() && !terminal &&
          acceptedRepair?.revision === expected && acceptedRepair.binding === binding && acceptedRepair.action === action) return true;
      if (expected !== revision || hidden && (hidden !== true || !Number.isSafeInteger(sequence) || sequence < 1)) return false;
      const ownsSeat = seatCurrent(role, binding);
      const parkedPhase = parkedRoomPhase();
      if (action === 'resume') {
        if (!canResume(role, ownsSeat, parkedPhase)) return false;
        error = undefined;
        resuming = true;
        nextRevision();
        seats = { host: binding };
        if (hidden) visibility.host = { sequence, hidden: true };
        prepare();
        return true;
      }
      if (terminal || room()?.status === 'expired' || parkedPhase === 'expired' || !ownsSeat) return false;
      if (action === 'end-interruption' && role === 'host' && parked && room()?.recoveryPlan) {
        terminate(retiring || active ? 'ending' : 'ended');
        return true;
      }
      if (action === 'repair' || action === 'repair-480p') {
        if (role !== 'host') return false;
        if (acceptedRepair?.revision === revision && acceptedRepair.binding === binding &&
            acceptedRepair.action === action && room()?.repair !== 'retry') return true;
        if (retiring || released() || active) return false;
        if (!startRepair?.(action === 'repair-480p')) return false;
        acceptedRepair = { revision, binding, action };
        if (parked) nextRevision();
        unsupportedAttempt = error = failure = undefined;
        return true;
      }
      if (parkedPhase) return false;
      if (released()) {
        if (action === 'retry-renewal') return role === 'host' && publication === active.publication.id &&
          active.publication.retryRenewal?.() === true;
        const slot = active.receivers[role];
        if (!['lost', 'audience-expired', 'audience-renewal-failed', 'audience-renewed'].includes(action) ||
            active.publication.id !== publication || slot?.seat !== binding ||
            !slot.binding || !active.publication.verify(role, slot.binding, proof, true)) return false;
        if (action === 'audience-renewed') active.audienceFailures.delete(role);
        else if (action !== 'lost') active.audienceFailures.add(role);
        if (action === 'lost' || action === 'audience-expired') delete active.receivers[role];
        return true;
      }
      if (action === 'cancel') {
        if (role !== 'host' || active?.dispatched || retiring?.dispatched) return false;
        reset('cancelled');
        return true;
      }
      if (action === 'hidden' || action === 'visible') {
        if (seats[role] !== binding || active?.dispatched || !Number.isSafeInteger(sequence) ||
            sequence <= 0 || sequence < (visibility[role]?.sequence ?? 0)) return false;
        const hidden = action === 'hidden';
        if (sequence === visibility[role]?.sequence) return hidden === visibility[role].hidden;
        // A newer Visible can overtake Hidden on the network. Retire the
        // old generation so both receivers must prove readiness again.
        if (preparation || staging) {
          endPreparation();
          retireOpening();
        }
        visibility[role] = { sequence, hidden };
        if (!hidden) prepare();
        return true;
      }
      if (action === 'allow') {
        if (active || seats[role] !== binding || !permission[role] || permission[role] !== publication || visibility[role]?.hidden) return false;
        delete permission[role];
        prepare();
        return true;
      }
      if (retiring) return false;
      if (action === 'confirm') {
        if (room()?.status === 'failed' || room()?.repair === 'offered' || unsupportedAttempt === attempt || (error && role !== 'host')) return false;
        error = undefined;
        if (failure === 'unavailable') endPreparation();
        if (!seats[role] && hidden) visibility[role] = { sequence, hidden: true };
        seats[role] ??= binding;
        failure = undefined;
        prepare();
        return true;
      }
      const receiver = active?.receivers[role];
      const expiredAudience = action === 'audience-expired';
      const withdrawal = action === 'lost' || action === 'connection-interrupted' || expiredAudience;
      if (!['receiving', 'releasing'].includes(phase) || !receiver || seats[role] !== binding ||
          active.publication.id !== publication ||
          !active.publication.verify(role, receiver.binding, proof, action === 'lost' || expiredAudience)) return false;
      if (withdrawal) {
        publicationFailed(active, expiredAudience ? { code: 'rtc-credentials-expired' } :
          action === 'connection-interrupted' ? { code: 'rtc-connection-interrupted' } : undefined);
        return true;
      }
      if (!Number.isSafeInteger(sequence) || sequence < (receiver.sequence ?? 0) ||
          sequence < (visibility[role]?.sequence ?? 0)) return false;
      if (['permission-pending', 'media-pending', 'connection-pending'].includes(action)) {
        if (active.dispatched) return false;
        if (action === 'connection-pending') receiver.reconnecting = true;
        if (action === 'permission-pending') {
          permission[role] = publication;
          receiver.reconnecting = false;
          receiver.permissionSequence = sequence;
        } else delete permission[role];
        receiver.sequence = sequence;
        receiver.ready = false;
        if (phase === 'releasing') {
          if (permission[role]) {
            endPreparation();
            retireOpening();
          } else publicationFailed(active, action === 'connection-pending' ? { code: 'rtc-connection-interrupted' } : undefined);
        }
        return true;
      }
      if (!['ready', 'gesture-ready'].includes(action) || visibility[role]?.hidden ||
          permission[role] && (action !== 'gesture-ready' || sequence < receiver.permissionSequence)) return false;
      if (phase === 'releasing') return receiver.ready;
      delete permission[role];
      receiver.sequence = sequence;
      receiver.reconnecting = false;
      receiver.ready = true;
      if (bothCurrent() && roles.every(role => active.receivers[role]?.ready)) release(active);
      return true;
    },
    control(role, binding, command) {
      refresh();
      return control(role, binding, command);
    },
    async close() {
      endPreparation();
      if (active) reset();
      await retiring?.cleanup;
      const old = retiring;
      if (old && (old.parking || !old.publication.resourcesClosed())) {
        settleRetirement(old, () => old.publication.reconcileClose(old.parking));
        await old.cleanup;
      }
      closed = !retiring || !retiring.parking && retiring.publication.resourcesClosed();
      return closed;
    },
  };
}
