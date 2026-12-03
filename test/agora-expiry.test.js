import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { configuredAgoraRtc } from '../src/agora-rtc.js';

const { AccessToken2 } = createRequire(import.meta.url)('agora-token/src/AccessToken2');

test('signed issue time and all privileges share the strict generation deadline', () => {
  const start = 1_800_000_000_999;
  let wall = start, monotonic = 10_000;
  let admitted = true;
  const runtime = {
    clockNow: () => monotonic,
    acquirePublisher: () => ({ publisherVideo: { width: 320, height: 180 }, launchPublisher() {} }),
  };
  const rtc = configuredAgoraRtc({ BILI_RTC_RUNTIME: 'owned', AGORA_APP_ID: '0'.repeat(32),
    AGORA_APP_CERTIFICATE: '1'.repeat(32) }, runtime, { wallNow: () => wall });
  const owner = rtc.acquirePublisher({ generation: 1, isCurrent: () => admitted,
    scope: { roomId: 'owned-room', attempt: 1 } });
  function expiry(role, expectedExpiry) {
    const token = new AccessToken2();
    assert(token.from_string(owner.audience(role).token));
    assert(token.verifySignature('1'.repeat(32)));
    assert.equal(token.issueTs, Math.floor(wall / 1000));
    assert.equal((token.issueTs + token.expire) * 1000, expectedExpiry);
    for (const duration of Object.values(token.services[0].__privileges)) {
      assert.equal((token.issueTs + duration) * 1000, expectedExpiry);
    }
  }
  wall += 3001;
  monotonic += 3001;
  expiry('host', 1_800_000_900_000);
  // A later wall observation with less monotonic lifetime remaining must
  // still sign at most the earlier equivalent deadline, rounded down.
  wall = start + 1001;
  monotonic = 10_000 + 5001;
  expiry('visitor', 1_800_000_896_000);
  admitted = false;
  assert.throws(() => owner.audience('host'), /no longer current/);
  admitted = true;
  monotonic = 10_000 + 900_000;
  assert.equal(owner.credentialsCurrent(), false);
  assert.throws(() => owner.audience('visitor'), /no longer current/);
});
