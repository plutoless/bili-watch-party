import { randomBytes, randomInt } from 'node:crypto';
import { once } from 'node:events';
import { accessSync, constants, lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { withPublisherInput } from './publisher-input.js';

const require = createRequire(import.meta.url);
const credentialLifetimeSeconds = 86_400;
export const credentialLifetimeMs = credentialLifetimeSeconds * 1000;
const key = /^[a-fA-F0-9]{32}$/;

function readerPath({ launchReader, readerExecutable }) {
  if (launchReader !== undefined) throw new Error('RTC signing requires the service-controlled reader');
  if (readerExecutable === undefined) return;
  try {
    if (typeof readerExecutable === 'string' && isAbsolute(readerExecutable) &&
        lstatSync(readerExecutable).isFile()) {
      accessSync(readerExecutable, constants.R_OK | constants.X_OK);
      return readerExecutable;
    }
  } catch { /* Do not disclose the supplied path in any rejection. */ }
  throw new Error('Invalid service-controlled reader executable');
}

export function mediaProcessEnv(env = process.env) {
  const { MAC_PUBLISHER_KEY, AGORA_APP_ID, AGORA_APP_CERTIFICATE, PRIVATE_SOURCE_S3_ACCESS_KEY_ID, PRIVATE_SOURCE_S3_SECRET_ACCESS_KEY, ...rest } = env;
  return rest;
}

export function configuredAgoraRtc(env, runtime, { wallNow = Date.now } = {}) {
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
  const { AccessToken2, ServiceRtc } = require('agora-token/src/AccessToken2');
  const clockNow = () => runtime.clockNow();
  return {
    participant(channel, uid) {
      const seconds = 120;
      const rtc = new ServiceRtc(channel, uid);
      rtc.add_privilege(ServiceRtc.kPrivilegeJoinChannel, seconds);
      rtc.add_privilege(ServiceRtc.kPrivilegePublishAudioStream, seconds);
      rtc.add_privilege(ServiceRtc.kPrivilegePublishVideoStream, seconds);
      const builder = new AccessToken2(app, certificate, Math.floor(wallNow() / 1000), seconds);
      builder.add_service(rtc);
      return { app, channel, uid, token: builder.build() };
    },
    clockNow, supportsDuration: runtime.supportsDuration,
    acquirePublisher({ scope, generation, duration, isCurrent, audienceReason, remote = false }) {
      const transport = remote ? { renewableAccess: true } : runtime.acquirePublisher({ scope, generation, duration, isCurrent });
      const { width, height } = transport?.publisherVideo ?? {};
      if (!remote && (typeof transport?.launchPublisher !== 'function' ||
          ![width, height].every(value => Number.isSafeInteger(value) && value > 0))) {
        throw new Error('Invalid owned RTC publisher transport');
      }
      const readerExecutable = readerPath(transport);
      const channel = 'bwp-' + randomBytes(16).toString('hex');
      const uidLimit = 0xffffffff;
      const publisher = randomInt(1, uidLimit);
      let receiverOffset = 0;
      let publisherDeadline;
      function times(wall, monotonic, end = publisherDeadline) {
        if (!end) return;
        const remaining = end.monotonic - monotonic;
        const issued = Math.floor(wall / 1000);
        const expiry = Math.floor(Math.min(end.wall, wall + remaining) / 1000);
        if (Number.isSafeInteger(issued) && issued > 0 && issued <= 0xffffffff &&
            Number.isSafeInteger(expiry) && expiry > issued && remaining > 0) return { issued, expiry };
      }
      let publisherTaken = false;
      let renewalPipe, pendingRenewal;
      function issue(uid, publishes = false, seatCurrent, issuedDeadline) {
        // Audience issuance requires a current publisher and starts its own lifetime.
        let launchDeadline, time;
        function sample() {
          const wall = wallNow();
          const now = clockNow();
          if (publishes) launchDeadline = { wall: wall + credentialLifetimeMs, monotonic: now + credentialLifetimeMs };
          time = times(wall, now, launchDeadline);
          return { now, credentialsCurrent: Boolean(time) };
        }
        if (!publishes && audienceReason) {
          const reason = audienceReason(seatCurrent, sample);
          if (reason) throw Object.assign(new Error('RTC credentials are no longer current'), { code: reason });
        } else {
          if (!isCurrent()) throw new Error('RTC credentials are no longer current');
          sample();
        }
        if (!time) throw new Error('RTC credentials are no longer current');
        const seconds = publishes ? time.expiry - time.issued : credentialLifetimeSeconds;
        const rtc = new ServiceRtc(channel, uid);
        rtc.add_privilege(ServiceRtc.kPrivilegeJoinChannel, seconds);
        if (publishes) {
          rtc.add_privilege(ServiceRtc.kPrivilegePublishAudioStream, seconds);
          rtc.add_privilege(ServiceRtc.kPrivilegePublishVideoStream, seconds);
          rtc.add_privilege(ServiceRtc.kPrivilegePublishDataStream, seconds);
        }
        // The official builder signs this timestamp without sampling its own wall clock.
        const builder = new AccessToken2(app, certificate, time.issued, seconds);
        builder.add_service(rtc);
        const token = builder.build();
        if (typeof token !== 'string' || !token.startsWith('007')) throw new Error('RTC token issuance failed');
        if (publishes) {
          if (issuedDeadline) issuedDeadline.value = launchDeadline;
          else publisherDeadline = launchDeadline;
        }
        return token;
      }
      return {
        ...transport,
        launchReader: undefined,
        readerExecutable,
        credentialsCurrent: monotonic => times(wallNow(), monotonic ?? clockNow()) !== undefined,
        audience(role, seatCurrent) {
          if (role !== 'host' && role !== 'visitor') throw new Error('Invalid owned RTC audience role');
          if (receiverOffset >= uidLimit - 1) throw new Error('RTC audience UIDs exhausted');
          const uid = (publisher + receiverOffset) % uidLimit + 1;
          const token = issue(uid, false, seatCurrent);
          receiverOffset++;
          return { app, channel, publisher, uid, token };
        },
        renewAudience(uid, seatCurrent) {
          if (typeof seatCurrent !== 'function' || !seatCurrent()) throw new Error('RTC audience seat is no longer current');
          return issue(uid, false, seatCurrent);
        },
        ...(transport.renewableAccess && {
          credentialRemainingMs() {
            return Math.max(0, Math.min(publisherDeadline.monotonic - clockNow(),
              Math.floor(publisherDeadline.wall / 1000) * 1000 - wallNow()));
          },
          ...(remote && {
            publisherGrant() {
              if (publisherTaken) throw new Error('Publisher grant already issued');
              publisherTaken = true;
              return { appId: app, channel, uid: String(publisher), token: issue(publisher, true) };
            },
          }),
          async renewPublisher(signal, deliver) {
            if (remote) {
              signal.throwIfAborted();
              if (!publisherTaken || !times(wallNow(), clockNow())) throw new Error('Expired publisher');
              const next = {};
              const accepted = await deliver(issue(publisher, true, undefined, next));
              if (accepted !== true || !isCurrent() || signal.aborted) throw new Error('Renewal unconfirmed');
              publisherDeadline = next.value;
              return;
            }
            signal.throwIfAborted();
            if (!renewalPipe || !isCurrent() || !times(wallNow(), clockNow())) throw new Error('RTC renewal unavailable');
            // An unacknowledged write may have reached the SDK. Wait on its own
            // reply across retries so a late acknowledgement cannot extend a different grant.
            if (!pendingRenewal) {
              const issued = {};
              const token = issue(publisher, true, undefined, issued);
              pendingRenewal = once(renewalPipe, 'data', { signal }).then(([reply]) => {
                if (reply.length === 1 && reply[0] === 0) return false;
                if (reply.length !== 1 || reply[0] !== 1 || !isCurrent() || signal.aborted) {
                  throw new Error('RTC renewal unconfirmed');
                }
                publisherDeadline = issued.value;
                return true;
              });
              renewalPipe.write(token + '\n');
            }
            let timer;
            try {
              const accepted = await Promise.race([pendingRenewal, new Promise(resolve => {
                timer = setTimeout(resolve, 5000, undefined);
              })]);
              if (accepted !== undefined) pendingRenewal = undefined;
              if (!accepted) throw Object.assign(new Error('RTC renewal pending or refused'), { code: 'rtc-service' });
            } finally { clearTimeout(timer); }
          },
        }),
        launchPublisher(request, cursor, sourceFd) {
          if (publisherTaken || request.generation !== generation || request.startup?.generation !== generation ||
              request.roomId !== scope.roomId || request.attempt !== scope.attempt) {
            throw new Error('Invalid owned RTC publisher launch');
          }
          const { width, height } = transport.publisherVideo;
          const token = issue(publisher, true);
          publisherTaken = true;
          const bytes = Buffer.from(JSON.stringify({ appId: app, channel, uid: String(publisher), token, width, height }));
          const child = withPublisherInput(join(request.inputDir, 'publisher.input'), bytes, fd =>
            transport.launchPublisher(request, cursor, { fd, env: mediaProcessEnv() }, sourceFd));
          if (transport.renewableAccess) {
            renewalPipe = child.stdio[10];
            renewalPipe.on('error', () => {}); // The active renewal or child owner handles transport loss.
          }
          return child;
        },
      };
    },
  };
}
