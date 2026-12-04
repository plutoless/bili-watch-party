import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { openingAcceptedPair, openingRefusedBeforeTransfer } from './detached-opening-owner.js';
import { createNativeOpening, launchOpeningReader, openingSourceIdentity, openOpeningSource } from './opening-native.js';
import { connectOpeningMedia } from './opening-transport.js';
import { openingWindowMs } from './rtc-opening.js';
import { extendedOpeningRecords } from './opening-reader-frame.js';

export function createRtcPublisher({ root, acquire, materializeSource }) {
  let generation = 0;
  function next() {
    const nativeGeneration = ++generation;
    return {
      prepare(scope, signal, authority) {
        const { source, identity, duration, expiresAt, isCurrent, onLoss, target } = authority;
        let descriptor = materializeSource ? undefined : openOpeningSource(source, identity);
        let snapshot;
        const bindingRoles = new WeakMap();
        let inputDir, native, transport, readerStop, owner, permit, preparedOrigin;
        let accepted = false;
        let profileId;
        let mayOwnChild = false;
        let cleanup;
        let retirement, reconciling, descriptorClose;
        let closed = false;
        const prepared = (async () => {
          if (materializeSource) {
            inputDir = await mkdtemp(join(root, 'rtc-opening-'));
            signal.throwIfAborted();
            snapshot = await materializeSource({ scope, identity, inputDir, signal });
            signal.throwIfAborted();
            if (!isCurrent()) throw new Error('Retired RTC publication');
            descriptor = openOpeningSource(snapshot.path, snapshot.identity);
          }
          const mediaPath = snapshot?.path ?? source;
          if (!isCurrent()) throw new Error('Retired RTC preparation');
          transport = acquire({ scope, target, generation: nativeGeneration, duration, isCurrent });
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
            inspectPrepared: transport.prepareProfile && (async (input, records) => {
              const { roomId, attempt, mediaPath, sourceIdentity, inputDir } = input;
              const profileSignal = AbortSignal.any([signal, AbortSignal.timeout(openingWindowMs)]);
              const interrupted = Promise.withResolvers();
              const listener = addAbortListener(profileSignal, () => interrupted.reject(profileSignal.reason));
              try {
                profileId = await Promise.race([Promise.resolve().then(() => {
                  profileSignal.throwIfAborted();
                  return transport.prepareProfile({
                    roomId, attempt, mediaPath, sourceIdentity, inputDir, target, signal: profileSignal,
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
          inputDir ??= await mkdtemp(join(root, 'rtc-opening-'));
          signal.throwIfAborted();
          preparedOrigin = await native.openingPreparation.prepare({
            roomId: scope.roomId, attempt: scope.attempt, mediaPath,
            // Raw Recovery keeps the approved zero-origin relay for custody. The native
            // publisher prepares the presentation target independently on FD 9.
            sourceIdentity: snapshot?.identity ?? identity, sourceFd: descriptor.fd, inputDir, signal,
            target: transport.rawRecovery ? undefined : target,
            ownCursor(stop) { readerStop = stop; },
          });
          if (!isCurrent()) throw new Error('Retired RTC preparation');
          const request = {
            roomId: scope.roomId, attempt: scope.attempt, mediaPath, inputDir,
            generation: nativeGeneration, startup: {
              epoch: scope.epoch, version: scope.version, expiresAt, ...(profileId && { profileId }),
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
          if (transport.rawRecovery) {
            await owner.awaitReady(signal);
            if (!isCurrent()) throw new Error('Retired RTC preparation');
            preparedOrigin = target;
          }
        })();
        void prepared.catch(() => { if (!signal.aborted) onLoss(); });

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

        function retire() {
          return retirement ??= (async () => {
            await prepared.catch(() => {});
            let result;
            try {
              result = await owner?.request({ op: 'retire', generation: nativeGeneration });
            } catch { /* Still verify process and reader close. */ }
            if (!await closeOwnedResources()) {
              cleanup = 'unconfirmed';
              return false;
            }
            cleanup = !mayOwnChild ? 'no-publisher'
              : result?.event === 'retired' && result.nativeCleanup !== 'unconfirmed' ? 'exact-retire' : 'process-close-only';
            return cleanup === 'exact-retire' || cleanup === 'no-publisher';
          })();
        }

        return {
          prepared,
          // A retired generation no longer owns the snapshot. A successor must
          // acquire the same current publication independently.
          ownedSnapshotMatches: () => closed || !snapshot || openingSourceIdentity(snapshot.path) === snapshot.identity,
          credentialsCurrent: () => transport?.credentialsCurrent?.() !== false,
          supportsPlaybackControl: () => transport?.roomPlaybackControls === true,
          control(op, target, canControl) {
            return owner.request({ op, target, canControl, generation: nativeGeneration });
          },
          bind(role) {
            const proof = randomUUID();
            const rtc = transport.audience(role);
            const displayAspect = transport.displayAspect?.();
            const binding = { proof, rtc, scope, receiverId: randomUUID(), ...(displayAspect && { displayAspect }) };
            bindingRoles.set(binding, role);
            return binding;
          },
          verify(role, binding, proof) { return bindingRoles.get(binding) === role && binding.proof === proof; },
          async release(grant) {
            if (grant.scope !== scope || grant.source !== source) throw new Error('Foreign RTC grant');
            await prepared;
            if (target && (grant.origin !== target || preparedOrigin?.pts !== target.pts ||
                preparedOrigin.sample !== target.sample)) throw new Error('Prepared reader missed the exact RTC target');
            if (!grant.isCurrent() || !owner.transportLive()) return;
            permit = grant;
            const result = await owner.request({
              op: 'release', generation: nativeGeneration, expiresAt: grant.expiresAt, canRelease: grant.isCurrent,
            });
            accepted = grant.isCurrent() && openingAcceptedPair(owner, result);
            if (accepted) return { scope, ...(target ? preparedOrigin : grant.origin) };
          },
          retire: exact => exact === scope ? retire() : false,
          resourcesClosed: () => closed,
          reconcileClose: exact => exact === scope && retirement ? retirement.then(closeOwnedResources) : false,
          snapshot: () => ({ spent: owner?.spent() ?? false, cleanup }),
        };
      },
    };
  }
  return { ...next(), successor: next };
}
