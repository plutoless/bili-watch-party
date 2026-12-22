import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { credentialLifetimeMs } from './agora-rtc.js';
import { openingWindowMs } from './opening-clock.js';
import { openingSourceIdentity } from './opening-native.js';
import { createRtcPublisher } from './rtc-publisher.js';

function scheduleDeadline(callback, delay) {
  const timer = setTimeout(callback, delay);
  timer.unref();
  return () => clearTimeout(timer);
}

// Native preparation and release use the established BOOTTIME grant window.
export function createRtcMedia(agora, {
  publisher = createRtcPublisher({ root: tmpdir(), acquire: agora.acquirePublisher }),
  schedule = scheduleDeadline,
} = {}) {
  const clock = agora.clockNow;

  return {
    participant: agora.participant,
    supportsDuration: agora.supportsDuration, stage: publisher.stage, attach: publisher.attach, close: publisher.close,
    prepare({ roomId, attempt, revision, source, startPosition = 0, remainingMs = openingWindowMs, isCurrent, onLoss, onStage }) {
      const expiresAt = clock() + Math.min(openingWindowMs, Math.ceil(remainingMs));
      const generation = randomUUID();
      const scope = Object.freeze({ roomId, attempt, generation, epoch: revision, version: 0 });
      const ticket = publisher.stage && source.ticket;
      const identity = ticket ? ticket.digest : openingSourceIdentity(source.path);
      if (!identity || source.verifiedTailIdentity && source.verifiedTailIdentity !== identity) throw new Error('The private RTC source is unavailable');

      const stop = new AbortController();
      let released = false, openingGapMs = 0;
      let releaseDispatched = false;
      let cancelDeadline;
      function authorityReason(seatCurrent, sample) {
        if (stop.signal.aborted || !isCurrent() || seatCurrent && !seatCurrent()) return 'rtc-stale-authority';
        if (!released && (ticket ? !ticket.current() : openingSourceIdentity(source.path) !== identity)) return 'rtc-source-changed';
        const { now, credentialsCurrent } = sample();
        if (!credentialsCurrent) return 'rtc-credentials-expired';
        if (!released && now >= expiresAt) {
          return releaseDispatched ? 'rtc-release-dispatched' : 'rtc-neutral-window-expired';
        }
      }
      const current = () => !authorityReason(undefined, () => ({ now: clock(), credentialsCurrent: true }));
      const publicationTime = (now = clock()) => ({ now, credentialsCurrent: native.credentialsCurrent(now) });
      const lost = error => {
        if (!stop.signal.aborted) onLoss(error);
      };
      const armWindow = () => {
        cancelDeadline?.();
        cancelDeadline = schedule(() => {
          if (stop.signal.aborted || released) return;
          const now = clock();
          if (now < expiresAt) armWindow();
          else if (authorityReason(undefined, () => publicationTime(now)) === 'rtc-neutral-window-expired') {
            onLoss('window');
          } else onLoss();
        }, Math.max(0, expiresAt - clock()));
      };
      const native = publisher.prepare(scope, stop.signal, {
        ticket, source: source.path, identity, verifiedAudioTail: ticket ? source.verifiedAudioTail : Boolean(source.verifiedTailIdentity), duration: source.duration, startPosition, isCurrent: current, onLoss: lost, onStage,
        audienceReason(seatCurrent, sample) {
          if (typeof seatCurrent !== 'function') return 'rtc-stale-authority';
          return authorityReason(seatCurrent, sample);
        },
        startupWindow() {
          if (!current()) throw new Error('Retired RTC preparation');
          return expiresAt;
        },
      });
      armWindow();
      let cancelRenewal, renewalFailed = false, retiring = false;
      function scheduleRenewal(delay = Math.min(credentialLifetimeMs, native.credentialRemainingMs?.() ?? credentialLifetimeMs) / 2) {
        cancelRenewal?.();
        if (native.renewPublisher && !retiring) cancelRenewal = schedule(renew, delay);
      }
      async function renew() {
        if (retiring || !current() || stop.signal.aborted) return;
        renewalFailed = false;
        try {
          await native.renewPublisher(stop.signal);
          scheduleRenewal();
        } catch (error) {
          if (retiring || stop.signal.aborted) return;
          if (error?.code === 'rtc-service' && native.credentialsCurrent()) {
            renewalFailed = true;
            scheduleRenewal(Math.min(30_000, native.credentialRemainingMs?.() ?? 30_000));
          } else lost(Object.assign(new Error('RTC renewal failed'), { code: 'rtc-service' }));
        }
      }
      const authorized = () => !authorityReason(undefined, publicationTime);
      return {
        id: generation,
        prepared: native.prepared,
        get openingGapMs() { return openingGapMs; },
        get renewalFailed() { return renewalFailed; },
        retryRenewal() {
          if (!renewalFailed || retiring || !current()) return false;
          cancelRenewal?.();
          void renew();
          return true;
        },
        get controls() { return native.controls; },
        bind: (role, seatCurrent) => native.bind(role === 'guest' ? 'visitor' : role, seatCurrent),
        renewAudience: (role, binding, seatCurrent) => released && authorized() &&
          native.renewAudience(role === 'guest' ? 'visitor' : role, binding, seatCurrent),
        verify: (role, binding, proof, withdrawal = false) => (withdrawal || authorized()) &&
          native.verify(role === 'guest' ? 'visitor' : role, binding, proof),
        async release(canRelease, dispatch) {
          const eligible = () => authorized() && canRelease();
          const receipt = await native.release({
            scope, source: source.path, expiresAt, isCurrent: eligible,
            dispatch() {
              if (!eligible() || !dispatch()) return false;
              releaseDispatched = true;
              return true;
            },
          });
          if (receipt?.scope !== scope || !eligible()) return false;
          // At most 100 ms plus the allowed 2.5 ms clock offset and one 48 kHz sample.
          if (Number.isSafeInteger(receipt.openingGapUs) && receipt.openingGapUs > 0 && receipt.openingGapUs <= 102_521) {
            openingGapMs = receipt.openingGapUs / 1000;
          }
          released = true;
          scheduleRenewal();
          cancelDeadline();
          return true;
        },
        async retire(savePosition) {
          retiring = true;
          cancelRenewal?.();
          cancelDeadline();
          if (!savePosition) stop.abort();
          try {
            return await native.retire(scope, savePosition);
          } finally {
            stop.abort();
          }
        },
        retirementConfirmed: native.retirementConfirmed,
        reconcileClose: savePosition => native.reconcileClose(scope, savePosition),
        resourcesClosed: native.resourcesClosed,
      };
    },
  };
}
