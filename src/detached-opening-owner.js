import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { verifiedOpeningClock } from './opening-clock.js';

const preTransferRefusals = new WeakMap();
const failedAcquisitions = new WeakMap();
const acceptedOpeningPairs = new WeakMap();

export function openingAcceptedPair(owner, result) {
  const pair = acceptedOpeningPairs.get(result);
  return pair?.owner === owner && pair?.isCurrent() === true;
}

export function openingRefusedBeforeTransfer(error, request) {
  return Boolean(request) && preTransferRefusals.get(error) === request;
}

export function openingAcquisitionClose(error, request, supervisor) {
  const acquisition = failedAcquisitions.get(error);
  if (acquisition && acquisition.request === request && acquisition.supervisor === supervisor) {
    return acquisition.confirmed;
  }
}

function refuseBeforeTransfer(request, reason) {
  const refusal = new Error(reason);
  preTransferRefusals.set(refusal, request);
  throw refusal;
}

function clockReceipt(value) {
  if (typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value)) return BigInt(value);
}

function cleanDrain(reply) {
  return reply.reason === 'clean-eof' &&
    [reply.videoFrames, reply.audioBlocks, reply.audioSamples].every(value => Number.isSafeInteger(value) && value > 0) &&
    reply.audioSamples === reply.audioBlocks * 480;
}

// The adapter supervises one opening generation on a caller-owned child.
function createOpeningAdapter(child, { generation, sample, domain, sourceIsLive, controlReplyFd, waitMs = 1_000,
  startup, startupReady, onOpeningStatus, preReadyNeutral, playbackReceipts }) {
  const replies = controlReplyFd === 6 ? child.stdio?.[6] : child.stdout;
  if (!replies) throw new Error('Opening publisher reply stream unavailable');
  let incarnation;
  let startupCleanup;
  let nextId = 1;
  let exited = false;
  let revoked = false;
  let preserveFinish = false;
  let replyDrainClosed = false;
  let bufferedFinish = false;
  let issueWriteAttempted = false;
  let permitRequest;
  let permit;
  let releaseId;
  let releaseFencedBeforeWrite = false;
  let releaseResult;
  let acceptedRelease;
  let released;
  let cleanup;
  let retirementRequest;
  let retirementReply;
  const retirementObserved = Promise.withResolvers();
  let spent = false;
  let pairReceived = false;
  let cursor;
  let terminal;
  const completion = playbackReceipts ? Promise.withResolvers() : undefined;
  const pending = new Map();
  const lossListeners = new Set();
  const transportLive = () => !exited && child.exitCode == null && child.signalCode == null &&
    !child.stdin.destroyed && !replies.readableEnded && !replies.destroyed;
  const sourceSettlement = sourceIsLive?.settlement ?? sourceIsLive;
  const unknown = reason => ({ event: 'unknown', sent: 'unknown', generation, reason });
  const accepted = reply => ['sent', 'partial'].includes(reply.event) &&
    reply.outcome === reply.event && reply.sent === true && reply.spent === true;
  const unknownDelivery = reply => reply.event === 'unknown' && reply.sent === 'unknown';

  function publishTerminal() {
    if ((!revoked || preserveFinish) && !bufferedFinish && acceptedRelease && terminal && cursor.committed) completion.resolve(terminal);
  }

  function receiptTimeIsCurrent(at) {
    try {
      return at <= sample().ns;
    } catch {
      connectionLost();
      return false;
    }
  }

  function receivePlayback(reply) {
    const retiringFinish = preserveFinish && !retirementReply && reply.outcome === 'finished';
    const draining = retiringFinish && retirementRequest?.written && !replyDrainClosed;
    if (!playbackReceipts || (revoked && !retiringFinish) || (exited && !draining) ||
        terminal || !pairReceived || reply.id !== releaseId ||
        reply.generation !== generation || reply.incarnation !== incarnation || reply.domain !== domain ||
        reply.permitId !== permit?.permitId || reply.cursorId !== cursor.id ||
        !Number.isSafeInteger(reply.pts) || reply.pts < 0) return;
    const at = clockReceipt(reply.atNs);
    if (reply.atNs !== undefined && (at === undefined || at < cursor.at || !receiptTimeIsCurrent(at))) return;
    if (reply.event === 'playback-checkpoint') {
      if (at !== undefined && at > cursor.at && at > (cursor.checkpoint?.at ?? 0n)) {
        cursor.checkpoint = { at, pts: reply.pts };
      }
      return;
    }
    if (reply.event === 'playback-clock') {
      if (revoked || exited || at === undefined || typeof reply.holding !== 'boolean' ||
          at <= cursor.at || at <= (cursor.display?.at ?? 0n)) return;
      cursor.display = { at, pts: reply.pts, holding: reply.holding };
      return;
    }
    if (reply.outcome === 'finished') {
      if (!cleanDrain(reply) || at === undefined) return;
    } else if (reply.outcome !== 'failed' || !['decoder', 'pacer-or-sender', 'seek'].includes(reply.reason)) return;
    // A failed publisher may have lost its clock. It can report the stop,
    // but that report cannot advance the last acknowledged source position.
    terminal = at === undefined ? { ...reply, pts: undefined } : reply;
    bufferedFinish = exited;
    publishTerminal();
  }

  function connectionLost() {
    if (exited) return;
    exited = true;
    // Disable writes at exit, but let the existing Retire waiter drain FD6.
    const draining = preserveFinish && retirementRequest?.written && !replyDrainClosed;
    for (const request of pending.values()) {
      if (!draining || request !== retirementRequest) request.finish(unknown('process-loss'));
    }
    if (!acceptedRelease || !terminal) {
      if (!draining) completion?.resolve();
      for (const listener of lossListeners) listener();
    }
    lossListeners.clear();
  }

  function endReplyDrain() {
    replyDrainClosed = true;
    connectionLost();
    retirementRequest?.finish(unknown('process-loss'));
    retirementObserved.resolve(retirementReply);
    if (!terminal || bufferedFinish && !retirementReply) completion?.resolve();
  }

  child.once('exit', connectionLost);
  child.once('close', controlReplyFd === 6 ? endReplyDrain : connectionLost);
  child.once('error', connectionLost);
  child.stdin.on('error', connectionLost);
  const lines = createInterface({ input: replies });
  if (controlReplyFd === 6) {
    // readline emits an unterminated tail at EOF. FD6 retirement evidence
    // must come from complete, ordered lines.
    replies.prependOnceListener('end', () => { replyDrainClosed = true; });
    lines.once('close', endReplyDrain);
    lines.once('error', endReplyDrain);
    replies.once('close', endReplyDrain);
  }
  lines.on('line', line => {
    if (replyDrainClosed) return;
    let reply;
    try {
      reply = JSON.parse(line);
    } catch {
      return;
    }
    if (startup && !revoked && reply?.event === 'opening-status' && reply.startupId === startup.id &&
        reply.generation === generation && reply.domain === domain) {
      onOpeningStatus?.(reply.stage);
      return;
    }
    if (startup && reply?.event === 'startup-close' && reply.startupId === startup.id &&
        reply.generation === generation && reply.domain === domain &&
        ['confirmed', 'not-acquired', 'unconfirmed'].includes(reply.nativeCleanup)) {
      if (startupCleanup !== undefined) startupCleanup = 'unconfirmed';
      else startupCleanup = reply.nativeCleanup;
      return;
    }
    if (!reply || !Number.isSafeInteger(reply.id)) return;
    if (['playback-terminal', 'playback-clock', 'playback-checkpoint'].includes(reply.event)) return receivePlayback(reply);
    // A spent permit vetoes silence even if delivery remains unknown and the wait has expired.
    if (reply.id === releaseId && reply.generation === generation && reply.incarnation === incarnation &&
        reply.domain === domain && reply.permitId === permit?.permitId &&
        (accepted(reply) || (unknownDelivery(reply) && reply.spent === true))) spent = true;
    const waiter = pending.get(reply.id) ??
      (retirementRequest?.item.id === reply.id ? retirementRequest : undefined);
    if (!waiter?.written || reply.generation !== waiter.item.generation) return;
    if (incarnation && (reply.incarnation !== incarnation || reply.domain !== domain)) return;
    waiter.receive(reply);
  });

  function exchange(item, accepts, beforeWrite = () => true, timeout = waitMs, qualifyReply, commitReply) {
    item = { id: nextId++, incarnation, domain, ...item };
    return new Promise(resolve => {
      const request = { item, written: false, finish, receive };
      const deadline = performance.now() + timeout;
      const timeoutReply = () => unknown('reply-timeout');
      const timer = setTimeout(() => finish(timeoutReply()), timeout);
      let replied = false;
      function receive(reply) {
        const receivedAt = commitReply && performance.now();
        if (!accepts(reply)) return;
        if (request === retirementRequest) {
          retirementReply ??= { ...reply, sent: ['sent', 'partial'].includes(reply.outcome) };
          retirementObserved.resolve(retirementReply);
        }
        if (commitReply) {
          // The timer might still be queued while FD6 delivers a line. Check
          // reception before publishing any new cursor to following lines.
          if (receivedAt >= deadline) return finish(timeoutReply());
          commitReply(reply);
        }
        if (!qualifyReply) return finish(reply);
        if (replied) return;
        replied = true;
        if (performance.now() >= deadline) return finish(timeoutReply());
        const deliver = result => finish(performance.now() < deadline ? result : timeoutReply());
        try {
          const outcome = qualifyReply(reply);
          if (outcome instanceof Promise) {
            void outcome.then(deliver, () => deliver(unknown('release-settlement')));
          } else {
            deliver(outcome);
          }
        } catch {
          deliver(unknown('release-settlement'));
        }
      }
      function finish(result) {
        if (!pending.delete(item.id)) return;
        clearTimeout(timer);
        child.stdin.removeListener('drain', write);
        resolve(result);
      }
      function write() {
        if (!pending.has(item.id)) return;
        if (exited || child.stdin.destroyed) return finish(unknown('process-loss'));
        if (child.stdin.writableNeedDrain) {
          child.stdin.once('drain', write);
          return;
        }
        try {
          if (beforeWrite() !== true) {
            if (item.op === 'release' && !request.written) releaseFencedBeforeWrite = true;
            return finish({ event: 'stale', sent: false, generation });
          }
          const bytes = JSON.stringify(item) + '\n';
          request.written = true;
          if (item.op === 'issue') issueWriteAttempted = true;
          if (item.op === 'release') releaseId = item.id;
          if (item.op === 'retire') retirementRequest = request;
          // A buffered write and its callback only establish local transport progress.
          child.stdin.write(bytes, error => {
            if (error) finish(unknown('write-error'));
          });
        } catch {
          finish(unknown('write-error'));
        }
      }
      pending.set(item.id, request);
      write();
    });
  }

  function openingReplyTime(expiry, fallback) {
    if (!preReadyNeutral) return fallback;
    const remaining = BigInt(expiry) - sample().ns;
    return remaining > 0n ? Number((remaining + 999_999n) / 1_000_000n) : 0;
  }

  const handshake = exchange({ op: 'hello', generation: 0 }, reply =>
    reply.event === 'hello' && typeof reply.incarnation === 'string' && reply.incarnation.length > 0 &&
    reply.permitId === '', undefined, openingReplyTime(startup?.expiryNs, 5_000)).then(reply => {
    if (reply.event === 'hello' && reply.domain !== domain) return unknown('clock-domain');
    if (reply.event === 'hello') {
      incarnation = reply.incarnation;
      startupReady?.();
    }
    return reply;
  });

  async function issue(canRelease, expiryNs) {
    const hello = await handshake;
    if (exited) return unknown('process-loss');
    if (hello.event !== 'hello') return hello;
    return exchange({ op: 'issue', generation, expiryNs }, response =>
      response.event === 'permit' && typeof response.permitId === 'string' && response.permitId.length > 0 &&
      response.expiryNs === expiryNs, canRelease, openingReplyTime(expiryNs, waitMs));
  }

  async function release({ expiresAt, canRelease, dispatch }) {
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) return unknown('invalid-cutoff');
    const cutoff = BigInt(expiresAt) * 1_000_000n;
    if (startup && !preReadyNeutral && String(cutoff) !== startup.expiryNs) return unknown('startup-cutoff-mismatch');
    const current = () => !revoked && sample().ns < cutoff && canRelease?.() === true;
    const authorized = () => current() && (!sourceIsLive || sourceIsLive() === true);
    permitRequest = issue(authorized, String(cutoff));
    const issued = await permitRequest;
    if (revoked && !issueWriteAttempted) return { event: 'stale', sent: false, generation };
    if (issued.event !== 'permit') return issued;
    permit = issued;

    const hasAuthority = () => permit === issued && transportLive() && current();
    const sourceStatus = () => sourceSettlement ? sourceSettlement() : true;
    const canSettle = () => hasAuthority() && sourceStatus() === true;
    function qualifyPair(reply) {
      if (!startup || reply.event !== 'sent' || reply.reason !== 'pair-accepted' ||
          reply.videoAccepted !== true || reply.audioAccepted !== true) return reply;
      const denied = () => unknown('release-settlement');
      if (!hasAuthority()) return denied();
      if (playbackReceipts) {
        pairReceived = true;
        cursor = { id: releaseId, at: 0n, committed: true };
      }
      const status = sourceStatus();
      const settle = eligible => eligible && canSettle() ? reply : denied();
      return status instanceof Promise ? status.then(settle) : settle(status);
    }
    // The same reply waiter stays pending during classification. Cap its
    // original wait by the remaining room cutoff, without extending either.
    const remainingMs = Number((cutoff - sample().ns + 999_999n) / 1_000_000n);
    const releaseWait = Math.max(0, preReadyNeutral ? remainingMs : Math.min(waitMs, remainingMs));
    releaseResult = await exchange({ op: 'release', generation, permitId: permit.permitId }, response =>
      response.permitId === permit.permitId && (
        accepted(response) ||
        (['expired', 'revoked'].includes(response.event) && response.outcome === response.event &&
          response.sent === false && response.spent === false) ||
        unknownDelivery(response)
      ), () => authorized() && (dispatch?.() ?? true), releaseWait, qualifyPair);
    if (!accepted(releaseResult)) return releaseResult;
    // exchange only accepts a response to the exact written Release.
    // Preserve that grant rather than borrowing authority from a later request.
    const result = { ...releaseResult, event: 'result' };
    if (canSettle()) {
      acceptedRelease = { result, canSettle };
      publishTerminal();
    }
    return result;
  }

  async function retire() {
    // Revocation is already set. Without an attempted issue there can be no
    // release. The supervisor still has to confirm the exact child exit.
    if (!issueWriteAttempted) {
      retirementReply = { event: 'retired', sent: false, generation };
      retirementObserved.resolve(retirementReply);
      return retirementReply;
    }
    const permit = await permitRequest;
    if (permit?.event !== 'permit') return unknown('permit-unresolved');
    const reply = await exchange({ op: 'retire', generation, permitId: permit.permitId }, response =>
      response.permitId === permit.permitId && response.event === 'retired' && (
        (['sent', 'partial'].includes(response.outcome) && response.spent === true && response.teardowns === 1) ||
        (!spent && ['expired', 'revoked'].includes(response.outcome) && response.spent === false &&
          (response.teardowns === 0 || response.teardowns === 1))
      ), undefined, preReadyNeutral ? 6_000 : waitMs);
    if (reply.event !== 'retired') return reply;
    return { ...reply, sent: ['sent', 'partial'].includes(reply.outcome) };
  }

  function control({ op, target, expectedPlaying, canControl }) {
    const current = () => !revoked && !terminal && acceptedRelease !== undefined && transportLive() && canControl?.() === true;
    if (!current() || !permit) return unknown('inactive-publisher');
    const started = sample().ns;
    // Seek needs up to six seconds to stage media before decoder cutover and acknowledgement.
    const timeoutMs = op === 'seek' ? 8_000 : 3_000;
    const cutoff = started + BigInt(timeoutMs) * 1_000_000n;
    const accepts = response => {
      if (response.permitId !== permit.permitId || response.op !== op) return false;
      const refused = response.event === 'control-refused';
      // Older publishers and refusals before the worker starts have no cursor.
      if (refused && response.pts === undefined) return true;
      if (refused && (op !== 'seek' || !playbackReceipts)) return false;
      if (response.event === 'control-failed') return playbackReceipts;
      if ((!refused && response.event !== 'controlled') || !Number.isSafeInteger(response.pts) ||
          response.pts < 0 || typeof response.playing !== 'boolean') return false;
      if (!playbackReceipts) return true;
      const at = clockReceipt(response.atNs);
      if (!current() || response.playing !== expectedPlaying || at === undefined ||
          at < started || at < cursor.at || at >= cutoff || !receiptTimeIsCurrent(at)) return false;
      if (refused) return response.cursorId === cursor.id;
      if (op === 'seek') {
        return response.cursorId === response.id && response.pts === target?.pts && response.sample === target.sample;
      }
      return response.cursorId === cursor.id;
    };
    const commit = response => {
      if (!playbackReceipts) return;
      if (response.event === 'control-refused' && response.pts !== undefined) {
        cursor.at = clockReceipt(response.atNs);
        cursor.display = response.holding === true
          ? { at: cursor.at, pts: response.pts, holding: true } : undefined;
        return;
      }
      if (response.event !== 'controlled') return;
      const at = clockReceipt(response.atNs);
      if (op === 'seek') cursor = { id: response.id, at, committed: false };
      else cursor = { ...cursor, at, display: undefined };
    };
    return exchange({
      op, generation, permitId: permit.permitId, expiryNs: String(cutoff), ...target,
    }, accepts, () => current() && sample().ns < cutoff, timeoutMs, undefined, commit);
  }

  return {
    transportLive,
    async awaitReady(signal) {
      signal.throwIfAborted();
      const interrupted = Promise.withResolvers();
      const listener = addAbortListener(signal, () => interrupted.reject(signal.reason));
      try {
        const reply = await Promise.race([handshake, interrupted.promise]);
        signal.throwIfAborted();
        if (reply.event !== 'hello' || !transportLive()) throw new Error('Native RTC preparation did not settle');
      } finally { listener[Symbol.dispose](); }
    },
    spent: () => spent,
    onLoss(listener) {
      if (!transportLive()) listener();
      else lossListeners.add(listener);
      return () => lossListeners.delete(listener);
    },
    startupCleanup() {
      return startup && !issueWriteAttempted ? startupCleanup ?? 'unconfirmed' : undefined;
    },
    canRecoverTimedOutRelease(expiresAt) {
      if (!permit || revoked || exited || child.stdin.destroyed || spent ||
          !Number.isSafeInteger(expiresAt)) return false;
      const localTimeout = releaseResult?.id === undefined && releaseResult?.reason === 'reply-timeout';
      if (releaseResult && !releaseFencedBeforeWrite && !localTimeout && releaseResult.event !== 'expired') return false;
      const cutoff = BigInt(expiresAt) * 1_000_000n;
      return permit.expiryNs === String(cutoff) && sample().ns >= cutoff;
    },
    confirmsRelease(result) { return acceptedRelease?.result === result && acceptedRelease.canSettle(); },
    confirmsRetirement(reply) { return reply.sent || !spent; },
    retirementReceipt: () => retirementReply,
    retirementObserved: retirementObserved.promise,
    confirmBufferedFinish(clean) {
      if (!bufferedFinish) return;
      if (!clean) {
        completion.resolve();
        return;
      }
      bufferedFinish = false;
      publishTerminal();
    },
    ...(playbackReceipts && { playback: {
      completion: completion.promise,
      checkpoint() {
        if (cursor?.committed && cursor.checkpoint) return cursor.checkpoint.pts / 1e6;
      },
      displayPosition() {
        const display = cursor?.display;
        if (!display || !cursor.committed || revoked || exited || terminal) return;
        const { at, pts, holding } = display;
        if (holding) return pts / 1e6;
        try {
          return pts / 1e6 + Math.max(0, Number(sample().ns - at) / 1e9);
        } catch {
          connectionLost();
        }
      },
      acknowledgeSeek(id) {
        if (revoked || cursor?.id !== id) return;
        cursor.committed = true;
        publishTerminal();
      },
    } }),
    request(item) {
      if (item.generation !== generation) return Promise.resolve(unknown('wrong-generation'));
      if (item.op === 'release') return released ??= release(item);
      if (['pause', 'resume', 'seek'].includes(item.op)) return control(item);
      if (item.op === 'retire' || item.op === 'cancel') {
        if (!revoked) preserveFinish = item.preserveFinish === true;
        revoked = true;
        if (!preserveFinish) completion?.resolve();
        // Keep one written retirement. Its matched reply can arrive after the wait.
        cleanup ??= retire();
        return cleanup.then(reply => item.op === 'cancel' && reply.event === 'retired'
          ? { ...reply, event: 'canceled', outcome: reply.sent ? reply.outcome : 'canceled-silent', teardown: 'requested' }
          : reply);
      }
      return Promise.resolve(unknown('unsupported-operation'));
    },
  };
}

// Own one detached generation at a time. A closed child without a matching
// retirement cannot free the slot for another opening.
export function createDetachedOpeningOwner({ sample, spawnChild, sourceGuard, controlReplyFd = 1, waitMs,
  nativeStartup = false, preReadyNeutral = false, requireCleanSpentExit = false, playbackReceipts = false }) {
  if (playbackReceipts && !preReadyNeutral) throw new TypeError('Playback receipts require native Release ownership');
  if (preReadyNeutral && !nativeStartup) throw new TypeError('Neutral preparation requires native startup ownership');
  if (nativeStartup && controlReplyFd !== 6) throw new TypeError('Native startup requires FD 6');
  if (controlReplyFd !== 1 && controlReplyFd !== 6) throw new TypeError('Invalid opening publisher reply descriptor');
  const { domain, sample: verifiedSample, clockNow } = verifiedOpeningClock(sample);

  async function waitForClose(closed, ms) {
    let timer;
    try {
      return await Promise.race([closed, new Promise(resolve => {
        timer = setTimeout(() => resolve(false), ms);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  let active;
  let closing = false;
  async function reap(scope, confirms = () => true) {
    if (!await scope.stop() || !confirms()) return false;
    if (scope.reapSource && (!await scope.reapSource() || !confirms())) return false;
    if (active === scope) active = undefined;
    return true;
  }

  const supervisor = {
    clockNow, nativeStartup,
    openGeneration(request) {
      const { generation, mediaPath, inputDir, roomId, attempt } = request;
      if (closing || active) {
        refuseBeforeTransfer(request, 'Detached opening slot unavailable');
      }
      // Capture the exact cursor's guard before taking ownership. The same
      // guard is checked by the writer after any wait for drain.
      const sourceIsLive = sourceGuard?.(request);
      if (sourceGuard && sourceIsLive?.() !== true) {
        refuseBeforeTransfer(request, 'No live prepared opening reader');
      }
      let startup;
      if (nativeStartup) {
        const { epoch, version, expiresAt, profileId } = request.startup ?? {};
        if (!roomId || !Number.isSafeInteger(attempt) || attempt < 1 || typeof epoch !== 'string' ||
            !Number.isSafeInteger(version) || version < 0 || !Number.isSafeInteger(expiresAt) ||
            expiresAt <= 0) refuseBeforeTransfer(request, 'No exact native startup grant');
        const cutoff = BigInt(expiresAt) * 1_000_000n;
        if (verifiedSample().ns >= cutoff) refuseBeforeTransfer(request, 'Native startup grant expired');
        if (profileId !== undefined && (!preReadyNeutral ||
            typeof profileId !== 'string' || !/^[a-f0-9]{64}$/.test(profileId))) {
          refuseBeforeTransfer(request, 'Invalid native startup profile');
        }
        const expiryNs = String(cutoff);
        const binding = Object.freeze([roomId, attempt, epoch, version, generation, domain, expiryNs,
          ...(profileId === undefined ? [] : [profileId])]);
        const digest = createHash('sha256').update(JSON.stringify(binding)).digest('hex');
        const id = profileId === undefined ? digest : 'profile:' + digest;
        const profile = profileId === undefined ? undefined
          : Object.freeze({ id: profileId, startupId: id, generation, binding });
        startup = Object.freeze({ id, generation, domain, expiryNs, ...(profile && { profile }) });
      }
      let removeSourceWatch;
      function stopStartup(child) {
        if (!startup) return;
        try {
          const stop = child.stdio?.[8];
          if (stop && !stop.writableEnded) stop.end();
        } catch {
          // The exact close and independent child reaping remain required.
        }
      }
      const acquired = Promise.withResolvers();
      let reaped = false;
      let cleanExit, cleanClose;
      let stopping;
      const scope = {
        stop() {
          if (reaped) return Promise.resolve(true);
          return stopping ??= acquired.promise.then(async owned => {
            if (!owned || reaped) return true;
            const { child, closed } = owned;
            stopStartup(child);
            try {
              child.stdin?.on('error', () => {});
              child.stdin?.end();
            } catch {
              // EOF is best effort. A broken pipe cannot skip termination.
            }
            if (await waitForClose(closed, preReadyNeutral ? 5_400 : 50)) return true;
            try { child.kill('SIGKILL'); } catch {
              // Only the exact child's close confirms reaping.
            }
            return waitForClose(closed, 500);
          });
        },
      };
      active = scope;
      let child;
      try {
        child = spawnChild({ generation, mediaPath, ...(inputDir && { inputDir, roomId, attempt }),
          ...(startup && { startup }), ...(preReadyNeutral && { authorized: request.sourceAuthorized }) }, reapSource => {
          if (scope.reapSource || typeof reapSource !== 'function') {
            throw new TypeError('Expected one source reaper for the detached generation');
          }
          scope.reapSource = () => Promise.resolve().then(reapSource).then(closed => closed === true, () => false);
        });
        if (!child) throw new Error('Detached opening child unavailable');
      } catch (error) {
        acquired.resolve(null);
        active = undefined;
        throw error;
      }
      child.once('exit', (code, signal) => { cleanExit = code === 0 && signal === null; });
      const closed = new Promise(resolve => child.once('close', (code, signal) => {
        cleanClose = code === 0 && signal === null;
        reaped = true;
        removeSourceWatch?.();
        resolve(true);
      }));
      child.once('error', () => {}); // Also covers errors before adapter pipe setup.
      acquired.resolve({ child, closed });
      let owner;
      try {
        if (closing) throw new Error('Detached opening slot unavailable');
        if (startup) {
          const stop = child.stdio?.[8];
          if (!stop?.writable) throw new Error('Native startup stop descriptor unavailable');
          stop.on('error', () => {});
          removeSourceWatch = sourceIsLive?.onLoss?.(() => stopStartup(child));
        }
        owner = createOpeningAdapter(child, { generation, sample: verifiedSample, domain, sourceIsLive,
          controlReplyFd, waitMs, startup, preReadyNeutral, playbackReceipts,
          onOpeningStatus: request.onOpeningStatus,
          startupReady: () => { request.onOpeningStatus?.('receiver-readiness'); if (!preReadyNeutral) removeSourceWatch?.(); } });
      } catch (error) {
        // Terminate once under the existing bounds. Exact close can arrive
        // later, even though no generation handle was safe to return.
        const confirmation = Promise.withResolvers();
        let finishing;
        scope.finishFailedAcquisition = () => finishing ??= reap(scope).then(closed => {
          if (closed) confirmation.resolve(true);
          else finishing = undefined;
          return closed;
        });
        void closed.then(scope.finishFailedAcquisition);
        void scope.stop();
        const failure = new Error(error instanceof Error ? error.message : 'Detached opening setup failed',
          { cause: error });
        failedAcquisitions.set(failure, { request, supervisor, confirmed: confirmation.promise });
        throw failure;
      }
      const confirmsRetirement = result => owner.confirmsRetirement(result) &&
        (!requireCleanSpentExit || !result.sent || cleanExit && cleanClose);
      const retirementEvidence = Promise.all([owner.retirementObserved, closed]).then(([result]) => {
        const exact = Boolean(result && confirmsRetirement(result) && owner.startupCleanup() !== 'unconfirmed');
        owner.confirmBufferedFinish(exact && cleanExit && cleanClose);
        return exact;
      });
      const generationOwner = {
        ...(owner.playback && { playback: owner.playback, retirementEvidence }),
        transportLive: owner.transportLive,
        awaitReady: owner.awaitReady,
        spent: owner.spent,
        onLoss: owner.onLoss,
        async reconcileRetirement() {
          const result = owner.retirementReceipt();
          if (!result || !await reap(scope, () => confirmsRetirement(result))) return false;
          return owner.startupCleanup() !== 'unconfirmed';
        },
        canRecoverTimedOutRelease(expiresAt) {
          return active === scope && !closing && !reaped && owner.canRecoverTimedOutRelease(expiresAt);
        },
        async request(item) {
          if (startup && item.generation === generation && (item.op === 'cancel' || item.op === 'retire')) {
            stopStartup(child);
          }
          const result = await owner.request(item);
          // The adapter has already matched the written Release and its
          // permit. Only a complete native pair can settle a late app view.
          if (startup && item.op === 'release' && result.event === 'result' && result.outcome === 'sent' &&
              result.reason === 'pair-accepted' && result.sent === true && result.spent === true &&
              result.videoAccepted === true && result.audioAccepted === true) {
            acceptedOpeningPairs.set(result, {
              owner: generationOwner,
              isCurrent: () => active === scope && !closing && !reaped && owner.confirmsRelease(result),
            });
          }
          if (result.event === 'retired' || result.event === 'canceled') {
            if (!await reap(scope, () => confirmsRetirement(result))) {
              return { event: 'unknown', sent: 'unknown', generation, ...(startup && { nativeCleanup: 'unconfirmed' }) };
            }
            const nativeCleanup = owner.startupCleanup();
            if (nativeCleanup) return { ...result, nativeCleanup };
          }
          return result;
        },
      };
      return generationOwner;
    },
    async close() {
      closing = true;
      const scope = active;
      if (scope && (!await scope.stop() ||
          (scope.finishFailedAcquisition ? !await scope.finishFailedAcquisition()
            : scope.reapSource && !await scope.reapSource()))) {
        throw new Error('Detached opening child exit unconfirmed');
      }
    },
  };
  return supervisor;
}
