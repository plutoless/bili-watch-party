import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { openingWindowMs } from './opening-clock.js';
import { openingSourceIdentity } from './opening-native.js';
import { createRtcPublisher } from './rtc-publisher.js';

// Native preparation and release use the established BOOTTIME grant window.
export function createRtcMedia(agora) {
  const clock = agora.clockNow;
  const publisher = createRtcPublisher({ root: tmpdir(), acquire: agora.acquirePublisher });

  return {
    prepare({ roomId, attempt, revision, source, isCurrent, onLoss }) {
      const generation = randomUUID();
      const scope = Object.freeze({ roomId, attempt, generation, epoch: revision, version: 0 });
      const identity = openingSourceIdentity(source.path);
      if (!identity) throw new Error('The private RTC source is unavailable');

      const stop = new AbortController();
      const expiresAt = clock() + openingWindowMs;
      let released = false;
      const current = () => !stop.signal.aborted && isCurrent() &&
        (released || clock() < expiresAt && openingSourceIdentity(source.path) === identity);
      const native = publisher.prepare(scope, stop.signal, {
        source: source.path, identity, duration: source.duration, expiresAt, isCurrent: current, onLoss,
      });
      const timer = setTimeout(onLoss, openingWindowMs);
      timer.unref();
      const authorized = () => current() && native.credentialsCurrent();
      return {
        id: generation,
        prepared: native.prepared,
        bind(role) {
          if (!authorized()) throw new Error('The RTC publication is no longer current');
          return native.bind(role === 'guest' ? 'visitor' : role);
        },
        verify: (role, binding, proof) => authorized() &&
          native.verify(role === 'guest' ? 'visitor' : role, binding, proof),
        async release(canRelease, dispatch) {
          const eligible = () => authorized() && canRelease();
          const receipt = await native.release({
            scope, source: source.path, expiresAt, isCurrent: eligible, dispatch,
          });
          if (receipt?.scope !== scope || !eligible()) return false;
          released = true;
          clearTimeout(timer);
          return true;
        },
        retire() {
          clearTimeout(timer);
          stop.abort();
          return native.retire(scope);
        },
        reconcileClose: () => native.reconcileClose(scope),
        resourcesClosed: native.resourcesClosed,
      };
    },
  };
}
