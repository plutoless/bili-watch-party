import { randomBytes, randomInt } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { withPublisherInput } from './publisher-input.js';

const require = createRequire(import.meta.url);
const credentialLifetimeMs = 15 * 60_000;
const key = /^[a-fA-F0-9]{32}$/;

export function withoutAgoraCredentials(env = process.env) {
  const { AGORA_APP_ID, AGORA_APP_CERTIFICATE, ...rest } = env;
  return rest;
}

export function configuredAgoraRtc(env, runtime) {
  const { AGORA_APP_ID: app, AGORA_APP_CERTIFICATE: certificate, BILI_RTC_RUNTIME: selection } = env;
  const configured = typeof app === 'string' && key.test(app) &&
    typeof certificate === 'string' && key.test(certificate);
  if ((app !== undefined || certificate !== undefined) && !configured) {
    throw new Error('Invalid Agora signing configuration');
  }
  if (selection === undefined) return;
  if (selection !== 'owned' || typeof runtime?.clockNow !== 'function' ||
      typeof runtime.acquirePublisher !== 'function') {
    throw new Error('RTC selection requires an owned RTC runtime');
  }
  if (!configured) throw new Error('RTC selection requires Agora signing configuration');
  const clock = runtime.clockNow();
  if (!Number.isSafeInteger(clock) || clock < 0) throw new Error('Invalid owned RTC runtime clock');
  const { RtcTokenBuilder, RtcRole } = require('agora-token');
  const clockNow = () => runtime.clockNow();
  return {
    clockNow,
    acquirePublisher({ scope, target, generation, isCurrent }) {
      const transport = runtime.acquirePublisher({ scope, target, generation });
      const { width, height } = transport?.publisherVideo ?? {};
      if (typeof transport?.launchPublisher !== 'function' ||
          ![width, height].every(value => Number.isSafeInteger(value) && value > 0)) {
        throw new Error('Invalid owned RTC publisher transport');
      }
      const channel = 'bwp-' + randomBytes(16).toString('hex');
      // Three nearby uint32 values on a fresh channel are distinct without retries.
      const publisher = randomInt(1, 0xfffffffe);
      const seats = { host: publisher + 1, visitor: publisher + 2 };
      const began = clockNow();
      const wallBegan = Date.now();
      const secondsLeft = () => Math.floor((credentialLifetimeMs -
        Math.max(0, clockNow() - began, Date.now() - wallBegan)) / 1000);
      let publisherTaken = false;
      function issue(uid, role) {
        const seconds = secondsLeft();
        if (!Number.isSafeInteger(seconds) || seconds < 1 || !isCurrent()) {
          throw new Error('RTC credentials are no longer current');
        }
        const token = RtcTokenBuilder.buildTokenWithUid(app, certificate, channel, uid, role, seconds, seconds);
        if (typeof token !== 'string' || !token.startsWith('007')) throw new Error('RTC token issuance failed');
        return token;
      }
      return {
        ...transport,
        credentialsCurrent: () => secondsLeft() > 0,
        audience(role) {
          if (!Object.hasOwn(seats, role)) throw new Error('Invalid owned RTC audience role');
          const uid = seats[role];
          return { app, channel, publisher, uid, token: issue(uid, RtcRole.SUBSCRIBER) };
        },
        launchPublisher(request, cursor) {
          if (publisherTaken || request.generation !== generation || request.startup?.generation !== generation ||
              request.roomId !== scope.roomId || request.attempt !== scope.attempt) {
            throw new Error('Invalid owned RTC publisher launch');
          }
          const token = issue(publisher, RtcRole.PUBLISHER);
          publisherTaken = true;
          const bytes = Buffer.from(JSON.stringify({ appId: app, channel, uid: String(publisher), token, width, height }));
          return withPublisherInput(join(request.inputDir, 'publisher.input'), bytes, fd =>
            transport.launchPublisher(request, cursor, { fd, env: withoutAgoraCredentials() }));
        },
      };
    },
  };
}
