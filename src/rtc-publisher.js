import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { openingAcceptedPair, openingRefusedBeforeTransfer } from './detached-opening-owner.js';
import { createNativeOpening, launchOpeningReader, openingSourceIdentity, openOpeningSource } from './opening-native.js';
import { connectOpeningMedia } from './opening-transport.js';
import { openingWindowMs } from './opening-clock.js';
import { extendedOpeningRecords } from './opening-reader-frame.js';

function sourceTarget(position, duration) {
  const sample = Math.round(position * 48_000);
  const pts = Math.round(sample * 1_000_000 / 48_000);
  if (Number.isSafeInteger(sample) && sample >= 0 && Number.isSafeInteger(pts) &&
      pts / 1_000_000 < duration) return { sample, pts };
}

export function createRtcPublisher({ root, acquire, cleanupWaitMs = 15_000 }) {
  let generation = 0;
  return {
    prepare(scope, signal, authority) {
      const nativeGeneration = ++generation;
      const { source, identity, duration, startPosition = 0, startupWindow, isCurrent, audienceReason, onLoss } = authority;
      const descriptor = openOpeningSource(source, identity);
      const bindingRoles = new WeakMap();
      let inputDir, native, transport, readerStop, owner, permit;
      let accepted = false;
      let profileId;
      let mayOwnChild = false;
      let retirement, reconciling, reconciliation, descriptorClose;
      let closed = false;
      let parking = false;
      const prepared = (async () => {
        const mediaPath = source;
        if (!isCurrent()) throw new Error('Retired RTC preparation');
        transport = acquire({ scope, generation: nativeGeneration, duration, isCurrent, audienceReason });
        const target = startPosition ? sourceTarget(startPosition, duration) : undefined;
        if (startPosition && (!target?.sample || transport.positionedOpening !== true)) {
          throw new Error('No approved RTC publisher for a positioned opening');
        }
        if (transport.initialRecordCount === extendedOpeningRecords && typeof transport.prepareProfile !== 'function') {
          throw new Error('Extended RTC opening requires an exact prepared profile');
        }
        const launchReader = transport.readerExecutable === undefined ? transport.launchReader :
          input => launchOpeningReader(input, transport.readerExecutable, transport.readerLibraryDirectory);
        native = createNativeOpening({
          sample: transport.sample, launchReader, controlReplyFd: 6,
          initialRecordCount: transport.initialRecordCount,
          nativeStartup: true, preReadyNeutral: true,
          requireCleanSpentExit: transport.rawOpening === true,
          playbackReceipts: transport.playbackReceipts === true,
          inspectPrepared: transport.prepareProfile && (async (input, records) => {
            const { roomId, attempt, mediaPath, sourceIdentity, inputDir } = input;
            const profileSignal = AbortSignal.any([signal, AbortSignal.timeout(openingWindowMs)]);
            const interrupted = Promise.withResolvers();
            const listener = addAbortListener(profileSignal, () => interrupted.reject(profileSignal.reason));
            try {
              profileId = await Promise.race([Promise.resolve().then(() => {
                profileSignal.throwIfAborted();
                return transport.prepareProfile({
                  roomId, attempt, mediaPath, sourceIdentity, inputDir, signal: profileSignal, target, verifiedAudioTail: authority.verifiedAudioTail,
                }, records);
              }), interrupted.promise]);
              profileSignal.throwIfAborted();
            } finally {
              listener[Symbol.dispose]();
            }
            if (typeof profileId !== 'string' || !/^[a-f0-9]{64}$/.test(profileId)) {
              throw new Error('Expected an exact prepared native profile identity');
            }
          }),
          spawnPublisher(request, cursor) {
            const child = transport.launchPublisher(request, cursor, descriptor.fd);
            connectOpeningMedia(child, cursor, request.authorized, onLoss, transport.initialRecordCount);
            return child;
          },
        });
        inputDir = await mkdtemp(join(root, 'rtc-opening-'));
        signal.throwIfAborted();
        const readerInput = {
          roomId: scope.roomId, attempt: scope.attempt, mediaPath,
          sourceIdentity: identity, sourceFd: descriptor.fd, inputDir, signal,
          ownCursor(stop) { readerStop = stop; },
          onReaderClose() {
            if (parking) void reconcileOnClosure().catch(() => {});
          },
        };
        try {
          await native.openingPreparation.prepare(readerInput);
        } catch (error) {
          if (!signal.aborted && isCurrent()) {
            await transport.classifyReaderFailure?.({ mediaPath, sourceIdentity: identity,
              signal: AbortSignal.any([signal, AbortSignal.timeout(openingWindowMs)]) });
          }
          throw error;
        }
        if (!isCurrent()) throw new Error('Retired RTC preparation');
        const request = {
          roomId: scope.roomId, attempt: scope.attempt, mediaPath, inputDir,
          generation: nativeGeneration, startup: {
            epoch: scope.epoch, version: scope.version, expiresAt: startupWindow(), ...(profileId && { profileId }),
          },
          onOpeningStatus(stage) {
            if (stage === 'connection-interrupted') onLoss({ code: 'rtc-connection-interrupted' });
            else if (stage === 'decoder-refused') onLoss({ code: 'decoder-refused' });
            else if (stage === 'rtc-warmup' || stage === 'receiver-readiness') authority.onStage?.(stage);
          },
          sourceAuthorized: () => !signal.aborted && isCurrent() && owner?.transportLive() === true &&
            (accepted || permit?.isCurrent() === true),
        };
        mayOwnChild = true;
        try {
          owner = native.openingOwner.openGeneration(request);
        } catch (error) {
          mayOwnChild = !openingRefusedBeforeTransfer(error, request);
          throw error;
        }
        owner.onLoss(onLoss);
      })();
      void prepared.catch(error => { if (!signal.aborted) onLoss(error); });

      function closeOwnedResources() {
        if (closed) return Promise.resolve(true);
        return reconciling ??= (async () => {
          const [publisherClosed, readerClosed, profileClosed] = await Promise.allSettled([
            Promise.resolve().then(() => native?.openingOwner.close()),
            Promise.resolve().then(() => readerStop?.() ?? true),
            Promise.resolve().then(() => transport?.closeProfile?.() ?? true),
          ]);
          if (publisherClosed.status !== 'fulfilled' || readerClosed.status !== 'fulfilled' ||
              readerClosed.value !== true || profileClosed.status !== 'fulfilled' || profileClosed.value !== true) {
            return false;
          }
          descriptorClose ??= Promise.resolve().then(() => descriptor?.close());
          await descriptorClose;
          if (inputDir) await rm(inputDir, { recursive: true, force: true });
          closed = true;
          return true;
        })().catch(() => false).finally(() => { reconciling = undefined; });
      }

      let stopped;
      const retirementConfirmed = Promise.withResolvers();
      function confirmRetirement(closedExactly) {
        if (closedExactly) retirementConfirmed.resolve(stopped ?? true);
        return closedExactly;
      }
      // The native Pause commits on the source cursor, between media writes.
      // Its position can only be exposed once the same publisher closes.
      async function confirmStop() {
        if (!accepted || !owner?.playback) return;
        const result = await owner.request({
          op: 'pause', generation: nativeGeneration, expectedPlaying: false,
          canControl: () => !signal.aborted && isCurrent(),
        });
        if (result.event !== 'controlled') return;
        const received = transport.sample().ns;
        const acknowledged = BigInt(result.atNs);
        if (received < acknowledged) return;
        stopped = {
          publication: scope.generation,
          position: result.pts / 1_000_000,
          stoppedAt: Date.now() - Number((received - acknowledged) / 1_000_000n),
        };
      }

      function retire(savePosition) {
        return retirement ??= (async () => {
          parking = savePosition;
          await prepared.catch(() => {});
          let result;
          if (savePosition) {
            await confirmStop().catch(() => {});
            // Match late native evidence even after the outward waits expire.
            // The same reconciliation owns all remaining resource closure.
            void owner?.retirementEvidence?.then(exact => { if (exact) return reconcileOnClosure(); }).catch(() => {});
          }
          try {
            result = await owner?.request({
              op: 'retire', generation: nativeGeneration, preserveFinish: savePosition,
            });
          } catch { /* Still verify process and reader close. */ }
          return await closeOwnedResources() && (!mayOwnChild ||
            result?.event === 'retired' && result.nativeCleanup !== 'unconfirmed');
        })().then(confirmRetirement);
      }

      async function reconcileClose() {
        if (await retirement) return true;
        if (!await closeOwnedResources()) return false;
        return !mayOwnChild || await owner?.reconcileRetirement() === true;
      }

      function reconcile() {
        return reconciliation ??= reconcileClose().then(confirmRetirement).finally(() => { reconciliation = undefined; });
      }

      async function reconcileOnClosure() {
        // An in-flight check may have already sampled a resource before its
        // close notification. Recheck the same retirement if that check fails.
        if (!await reconciliation) await reconcile();
      }

      async function boundedCleanup(attempt) {
        if (transport?.playbackReceipts !== true) return attempt;
        // An outward timeout never releases handle custody. Future attempts
        // still observe the same retirement or reconciliation in progress.
        let timer;
        try {
          return await Promise.race([attempt, new Promise(resolve => { timer = setTimeout(resolve, cleanupWaitMs, false); })]);
        } catch {
          return false;
        } finally {
          clearTimeout(timer);
        }
      }

      let playback;
      function playbackControls() {
        if (!owner?.playback) return;
        if (playback) return playback;
        let appliedSeek;
        let pendingSeek;
        return playback = {
          checkpoint: () => owner.playback.checkpoint?.(),
          displayPosition: () => owner.playback.displayPosition?.(),
          completion: owner.playback.completion.then(receipt => receipt && ({
            publication: scope.generation, outcome: receipt.outcome, reason: receipt.reason,
            position: receipt.pts === undefined ? undefined : receipt.pts / 1_000_000,
            seek: appliedSeek?.id === receipt.cursorId ? appliedSeek.operation : undefined,
          })),
          async execute(operation, current) {
            const canControl = () => accepted && !signal.aborted && isCurrent() && current();
            const { action, playing, position } = operation;
            if (!canControl() || operation.roomId !== scope.roomId || operation.publication !== scope.generation) {
              return { operation, outcome: 'unconfirmed' };
            }
            const op = action === 'play' ? 'resume' : action;
            const target = op === 'seek' ? sourceTarget(position, duration) : undefined;
            if (op === 'seek' && !target) return { operation, outcome: 'refused' };
            const reply = await owner.request({ op, generation: nativeGeneration, target, canControl, expectedPlaying: playing });
            if (!canControl()) return { operation, outcome: 'unconfirmed' };
            if (reply.event === 'controlled') {
              if (op === 'seek') pendingSeek = { operation, id: reply.cursorId };
              return { operation, outcome: 'applied', position: reply.pts / 1_000_000, playing: reply.playing };
            }
            if (reply.event === 'control-refused') {
              const retained = reply.pts === undefined ? undefined : reply.pts / 1_000_000;
              return { operation, outcome: 'refused', retained };
            }
            if (reply.event === 'control-failed') return { operation, outcome: 'failed' };
            return { operation, outcome: 'unconfirmed' };
          },
          acknowledgeSeek(operation) {
            if (signal.aborted || pendingSeek?.operation !== operation) return;
            appliedSeek = pendingSeek;
            pendingSeek = undefined;
            owner.playback.acknowledgeSeek(appliedSeek.id);
          },
        };
      }

      return {
        prepared,
        get controls() { return playbackControls(); },
        get credentialRemainingMs() { return transport?.credentialRemainingMs; },
        get renewPublisher() { return transport?.renewPublisher; },
        renewAudience(role, binding, seatCurrent) {
          if (bindingRoles.get(binding) !== role) return;
          const token = transport.renewAudience(binding.rtc.uid, seatCurrent);
          binding.rtc.token = token;
          return token;
        },
        credentialsCurrent: monotonic => transport?.credentialsCurrent?.(monotonic) === true,
        bind(role, seatCurrent) {
          const proof = randomUUID();
          const rtc = transport.audience(role, seatCurrent);
          const displayAspect = transport.displayAspect?.();
          const binding = { proof, rtc, scope, receiverId: randomUUID(), ...(displayAspect && { displayAspect }) };
          bindingRoles.set(binding, role);
          return binding;
        },
        verify(role, binding, proof) { return bindingRoles.get(binding) === role && binding.proof === proof; },
        async release(grant) {
          if (grant.scope !== scope || grant.source !== source) throw new Error('Foreign RTC grant');
          await prepared;
          if (!grant.isCurrent() || !owner.transportLive()) return;
          permit = grant;
          const result = await owner.request({
            op: 'release', generation: nativeGeneration, expiresAt: grant.expiresAt,
            canRelease: grant.isCurrent, dispatch: grant.dispatch,
          });
          accepted = grant.isCurrent() && openingAcceptedPair(owner, result);
          if (accepted) return { scope, openingGapUs: result.openingGapUs };
        },
        async retire(exact, savePosition) {
          if (exact !== scope || !await boundedCleanup(retire(savePosition))) return false;
          return savePosition && stopped ? stopped : true;
        },
        retirementConfirmed: retirementConfirmed.promise,
        resourcesClosed: () => closed,
        async reconcileClose(exact, savePosition) {
          if (exact !== scope || !retirement) return false;
          if (transport?.playbackReceipts !== true) return reconcileClose();
          if (!await boundedCleanup(reconcile())) return false;
          return savePosition && stopped ? stopped : true;
        },
      };
    },
  };
}
