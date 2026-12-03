import assert from 'node:assert/strict';
import test from 'node:test';
import { configuredAgoraRtc } from '../src/agora-rtc.js';

test('env-configured signing refuses injected reader spawn code', () => {
  let childRequested = false;
  const env = { BILI_RTC_RUNTIME: 'owned', AGORA_APP_ID: '0'.repeat(32), AGORA_APP_CERTIFICATE: '1'.repeat(32) };
  const rtc = configuredAgoraRtc(env, {
    clockNow: () => 1000,
    acquirePublisher: () => ({
      publisherVideo: { width: 320, height: 180 },
      launchPublisher() {},
      launchReader() { childRequested = true; },
    }),
  });
  assert.throws(() => rtc.acquirePublisher({ scope: { roomId: 'owned', attempt: 1 },
    generation: 1, isCurrent: () => true }), /service-controlled reader/);
  assert.equal(childRequested, false);
});
