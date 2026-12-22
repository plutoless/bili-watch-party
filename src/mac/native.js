import { once } from 'node:events';
import { join } from 'node:path';
import { createRtcPublisher } from '../rtc-publisher.js';
import { openingSourceIdentity } from '../opening-native.js';
import { withPublisherInput } from '../publisher-input.js';

export function nativeJob(runtime, root, job) {
  const { scope, signal, grant, path, current, until, onLoss, duration, startPosition, verifiedAudioTail } = job;
  let transport, lease, renewal;
  const heartbeat = () => lease?.write(until() + ' ' + job.deadline() + '\n');
  const publisher = createRtcPublisher({
    root,
    acquire(input) {
      transport = runtime.acquirePublisher(input);
      return {
        ...transport,
        launchPublisher(request, cursor, sourceFd) {
          if (!current()) throw new Error('Publisher expired');
          const { width, height } = transport.publisherVideo;
          const bytes = Buffer.from(JSON.stringify({ ...grant, width, height }));
          const child = withPublisherInput(join(request.inputDir, 'publisher.input'), bytes, (fd) =>
            transport.launchPublisher(request, cursor, { fd }, sourceFd),
          );
          renewal = child.stdio[10];
          lease = child.stdio[11];
          lease.on('error', () => {});
          renewal.on('error', () => {});
          heartbeat();
          return child;
        },
      };
    },
  });
  const neutral = Promise.withResolvers();
  const native = publisher.prepare(scope, signal, {
    source: path,
    identity: openingSourceIdentity(path),
    verifiedAudioTail,
    duration,
    startPosition,
    isCurrent: current,
    onLoss,
    onStage(stage) {
      job.onStage(stage);
      if (stage === 'receiver-readiness') neutral.resolve();
    },
    startupWindow: () => job.expiresAt,
  });
  signal.addEventListener('abort', () => neutral.reject(new Error('Retired startup')), { once: true });
  return {
    prepared: Promise.all([native.prepared, neutral.promise]),
    release: native.release,
    retire: native.retire,
    reconcileClose: native.reconcileClose,
    get controls() {
      return native.controls;
    },
    aspect: () => transport.displayAspect(),
    heartbeat,
    async renew(token) {
      if (!current() || !renewal || !/^007[A-Za-z0-9+/=]{1,4093}$/.test(token)) return false;
      const reply = once(renewal, 'data', { signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]) });
      renewal.write(token + '\n');
      const [result] = await reply;
      return current() && result.length === 1 && result[0] === 1;
    },
  };
}
