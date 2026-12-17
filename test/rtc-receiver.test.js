import assert from 'node:assert/strict';
import { setImmediate, setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { createRtcReceiver } from '../public/rtc-receiver.js';

const scope = { roomId: 'room', attempt: 1, epoch: 1, version: 1, generation: 'g1' };
const binding = { scope, proof: 'selected-receiver', rtc: { app: 'app', channel: 'channel', token: 'token', uid: 21, publisher: 20 } };

async function selectedReceiver(t, opening, renew, onRenewal) {
  const handler = new Map();
  const calls = [];
  const pending = new Map();
  const join = Promise.withResolvers();
  const start = Promise.withResolvers();
  const sdk = {
    connectionState: 'CONNECTING',
    remoteUsers: [],
    on: (event, fn) => handler.set(event, fn),
    off: event => handler.delete(event),
    setClientRole: async () => {},
    join() { start.resolve(); return join.promise; },
    subscribe(user, lane) {
      calls.push([user.uid, lane]);
      const settle = Promise.withResolvers();
      pending.set(lane, () => {
        user[lane + 'Track'] = { getMediaStreamTrack: () => Object.assign(new EventTarget(), {
          readyState: 'live', muted: false,
        }), stop() {} };
        settle.resolve();
      });
      return settle.promise;
    },
    async leave() { closes++; },
  };
  let closes = 0, losses = 0;
  const reasons = [], interruptions = [];
  const makeElement = () => Object.assign(new EventTarget(), {
    srcObject: null, paused: true, readyState: 2, frames: 0,
    getVideoPlaybackQuality() { return { totalVideoFrames: this.frames, droppedVideoFrames: 0 }; },
    async play() { this.paused = false; this.frames++; },
    pause() { this.paused = true; },
  });
  const audio = makeElement(), video = makeElement();
  const receiver = createRtcReceiver({ loadSdk: () => ({ disableLogUpload() {}, createClient: () => sdk }),
    mediaStream: track => ({ track }), audio });
  const oldDocument = globalThis.document;
  globalThis.document = { hidden: false };
  const attachment = receiver.attach({ binding, scope, video, opening, renew, onRenewal, onInterruption: reason => interruptions.push(reason), onLoss(reason) { losses++; reasons.push(reason); } });
  t.after(async () => {
    attachment.detach();
    join.resolve(binding.rtc.uid);
    for (const settle of pending.values()) settle();
    await setImmediate();
    globalThis.document = oldDocument;
  });
  await start.promise;
  return {
    sdk, calls, audio, video, pending, attachment, reasons, interruptions, losses: () => losses, closes: () => closes,
    finishJoin(uid = binding.rtc.uid) { sdk.connectionState = 'CONNECTED'; join.resolve(uid); },
    emit(event, ...args) { void handler.get(event)?.(...args); },
  };
}

async function attachPublishedPair(r) {
  const publisher = { uid: binding.rtc.publisher, hasAudio: true, hasVideo: true };
  r.sdk.remoteUsers = [publisher];
  r.finishJoin();
  await setImmediate();
  for (const type of ['audio', 'video']) r.pending.get(type)();
  await r.attachment.tracksReady;
  return publisher;
}

test('opening mute preserves the receiver for unmute and a fresh authorized frame', async t => {
  const r = await selectedReceiver(t);
  await attachPublishedPair(r);
  r.audio.play = async () => { throw new DOMException('Gesture required', 'NotAllowedError'); };
  await assert.rejects(r.attachment.authorize({ gesture: false }), { name: 'NotAllowedError' });
  assert.equal(r.attachment.tracksPresent(), true);
  assert.equal(r.audio.paused, true);
  r.audio.dispatchEvent(new Event('pause'));
  assert.equal(r.losses(), 0);

  const track = r.audio.srcObject.track;
  track.muted = true;
  track.dispatchEvent(new Event('mute'));
  assert.equal(r.attachment.tracksPresent(), false);
  track.muted = false;
  track.dispatchEvent(new Event('unmute'));
  r.audio.play = async () => { r.audio.paused = false; };
  assert.equal(await r.attachment.authorize({ gesture: true }), binding.proof);
  assert.equal(r.losses(), 0);
  assert.equal(r.closes(), 0);
  track.dispatchEvent(new Event('ended'));
  await setImmediate();
  assert.equal(r.closes(), 1);
});

test('released receiver keeps SDK withdrawal semantics through local mute and pause', async t => {
  let opening = true;
  const r = await selectedReceiver(t, () => opening);
  const publisher = await attachPublishedPair(r);
  assert.equal(await r.attachment.authorize({ gesture: false }), binding.proof);
  opening = false;

  const track = r.audio.srcObject.track;
  track.muted = true;
  track.dispatchEvent(new Event('mute'));
  r.audio.pause();
  r.audio.dispatchEvent(new Event('pause'));
  assert.equal(r.losses(), 0);
  assert.equal(r.attachment.tracksPresent(), true);
  r.emit('user-unpublished', publisher, 'audio');
  assert.equal(r.losses(), 1);
  await setImmediate();
  assert.equal(r.closes(), 1);
});

test('released receiver can authorize paused media without any fresh frames', async t => {
  const r = await selectedReceiver(t, () => false);
  await attachPublishedPair(r);
  r.video.play = async () => { r.video.paused = false; };
  r.audio.play = async () => { throw new DOMException('Gesture required', 'NotAllowedError'); };
  await assert.rejects(r.attachment.authorize({ gesture: false }), { name: 'NotAllowedError' });
  r.audio.play = async () => { r.audio.paused = false; };
  await r.attachment.authorize({ gesture: true });
  assert.equal(r.video.frames, 0);
  assert.equal(r.attachment.tracksPresent(), true);
});

test('paused tracks stay attached through pending autoplay and fence a late play after detach', async t => {
  const r = await selectedReceiver(t, () => false);
  await attachPublishedPair(r);
  const play = Promise.withResolvers();
  r.video.play = () => play.promise;
  r.audio.play = async () => { throw new DOMException('Gesture required', 'NotAllowedError'); };
  await assert.rejects(r.attachment.authorize({ gesture: false }), { name: 'NotAllowedError' });
  assert.equal(r.attachment.tracksPresent(), true);

  r.audio.play = async () => {};
  const authorize = r.attachment.authorize({ gesture: true });
  let settled = false;
  void authorize.then(() => { settled = true; }, () => { settled = true; });
  await setImmediate();
  assert.equal(settled, false);
  assert.equal(r.attachment.tracksPresent(), true);
  assert.equal(r.video.frames, 0);
  r.attachment.detach();
  await setImmediate();
  play.resolve();
  await assert.rejects(authorize, { name: 'AbortError' });
  assert.equal(r.video.srcObject, null);
  assert.equal(r.audio.srcObject, null);
  assert.equal(r.losses(), 0);
});

test('selected cached tracks can become Ready without publication events', async t => {
  const r = await selectedReceiver(t);
  const publisher = { uid: 20, hasAudio: true, hasVideo: false };
  r.sdk.remoteUsers = [{ uid: '20', hasAudio: true, hasVideo: true }, publisher];
  await setImmediate();
  assert.deepEqual(r.calls, []);
  r.finishJoin();
  await setImmediate();
  assert.deepEqual(r.calls, [[20, 'audio']]);
  r.pending.get('audio')();
  publisher.hasVideo = true;
  for (let attempt = 0; attempt < 12 && !r.pending.has('video'); attempt++) await setTimeout(20);
  assert.deepEqual(r.calls, [[20, 'audio'], [20, 'video']]);
  assert.equal(r.video.paused, true);
  assert.equal(r.audio.paused, true);
  r.pending.get('video')();
  assert.equal(await r.attachment.authorize({ gesture: false }), binding.proof);
});

test('existing publication events wait for exact join and deduplicate with cache and repeats', async t => {
  const r = await selectedReceiver(t);
  const publisher = { uid: 20, hasAudio: true, hasVideo: true };
  r.sdk.remoteUsers = [publisher];
  r.emit('user-published', publisher, 'video');
  r.emit('user-published', { uid: '20' }, 'audio');
  assert.deepEqual(r.calls, []);
  r.finishJoin();
  await setImmediate();
  r.emit('user-published', publisher, 'video');
  r.emit('user-published', publisher, 'audio');
  assert.deepEqual(r.calls, [[20, 'video'], [20, 'audio']]);
  r.pending.get('video')();
  r.pending.get('audio')();
  await setImmediate();
  r.emit('user-published', publisher, 'audio');
  assert.equal(r.calls.length, 2);
  const play = r.audio.play;
  r.audio.play = async () => { throw new DOMException('Gesture required', 'NotAllowedError'); };
  await assert.rejects(r.attachment.authorize({ gesture: false }), { name: 'NotAllowedError' });
  r.audio.play = play;
  assert.equal(await r.attachment.authorize({ gesture: true }), binding.proof);
});

test('cache requires published exact lanes and retirement fences pending and future tracks', async t => {
  const r = await selectedReceiver(t);
  const publisher = { uid: 20, hasAudio: false, hasVideo: undefined };
  r.sdk.remoteUsers = [{ uid: '20', hasAudio: true, hasVideo: true }, { uid: 22, hasAudio: true }, publisher];
  r.finishJoin();
  await setImmediate();
  assert.deepEqual(r.calls, []);
  publisher.hasAudio = true;
  for (let attempt = 0; attempt < 12 && !r.pending.has('audio'); attempt++) await setTimeout(20);
  assert.deepEqual(r.calls, [[20,'audio']]);
  publisher.hasAudio = false;
  r.emit('user-unpublished', publisher, 'audio');
  publisher.hasVideo = true;
  r.pending.get('audio')();
  r.emit('user-published', publisher, 'video');
  await setImmediate();
  assert.deepEqual(r.calls, [[20,'audio']]);
  assert.equal(r.audio.srcObject, null);
  assert.equal(r.video.srcObject, null);
  assert.equal(r.losses(), 1);
  assert.equal(r.closes(), 1);
});

test('wrong join UID and aborted join cannot subscribe cached or queued publications', async t => {
  for (const aborted of [false, true]) await t.test(aborted ? 'aborted join' : 'wrong UID', async inner => {
    const r = await selectedReceiver(inner);
    const publisher = { uid: 20, hasAudio: true, hasVideo: true };
    r.sdk.remoteUsers = [publisher];
    r.emit('user-published', publisher, 'audio');
    if (aborted) r.attachment.detach();
    r.finishJoin(aborted ? binding.rtc.uid : String(binding.rtc.uid));
    await setImmediate();
    assert.deepEqual(r.calls, []);
    assert.equal(r.closes(), 1);
  });
});

test('deferred attachment retires the exact client and reserves its slot until Leave', async () => {
  const makeElement = () => ({ pause() {}, srcObject: null });
  const receiver = createRtcReceiver({ audio: makeElement() });
  const oldLoad = Promise.withResolvers();
  const oldJoin = Promise.withResolvers();
  const oldLeave = Promise.withResolvers();
  const events = [];
  const options = { binding, scope, onLoss() {} };
  const retired = receiver.attach({ ...options, video: makeElement(), loadSdk: () => oldLoad.promise });
  await setImmediate();
  retired.detach();
  oldLoad.resolve({ disableLogUpload() {}, createClient() { events.push('obsolete load'); } });
  await assert.rejects(retired.tracksReady, { name: 'AbortError' });
  assert.deepEqual(events, []);

  const start = (label, join, leave) => {
    const sdk = {
      on() {}, off() {}, async setClientRole() {},
      join: () => join.promise, leave() { events.push('leave ' + label); return leave.promise; },
    };
    return receiver.attach({ ...options, video: makeElement(), loadSdk: () => ({
      disableLogUpload() {}, createClient: () => sdk,
      onClient(client, selected) {
        assert.equal(client, sdk);
        events.push((selected ? 'select ' : 'retire ') + label);
      },
    }) });
  };
  const first = start('first', oldJoin, oldLeave);
  await setImmediate();
  first.detach();
  const nextJoin = Promise.withResolvers();
  const nextLeave = Promise.withResolvers();
  const next = start('next', nextJoin, nextLeave);
  await setImmediate();
  assert.deepEqual(events, ['select first', 'retire first', 'select next']);
  oldJoin.resolve(binding.rtc.uid);
  await setImmediate();
  assert.deepEqual(events, ['select first', 'retire first', 'select next', 'leave first']);
  next.detach();
  nextJoin.resolve(binding.rtc.uid);
  await setImmediate();
  assert.equal(receiver.canAttach(), false);
  assert.deepEqual(events.slice(-2), ['retire next', 'leave next']);
  oldLeave.resolve();
  nextLeave.resolve();
  await Promise.allSettled([first.tracksReady, next.tracksReady]);
  assert.equal(receiver.canAttach(), true);
});

test('a failed client selection still retires and leaves the acquired client', async () => {
  const receiver = createRtcReceiver({ audio: { pause() {} } });
  const events = [];
  const video = { pause() {} };
  const sdk = {
    on() {}, off() {}, join() { events.push('join'); }, async leave() { events.push('leave'); },
  };
  const attachment = receiver.attach({ binding, scope, video, onLoss() {}, loadSdk: () => ({
    disableLogUpload() {}, createClient: () => sdk,
    onClient(client, selected) {
      assert.equal(client, sdk);
      events.push(selected ? 'select' : 'retire');
      throw new Error('observer failed');
    },
  }) });
  await assert.rejects(attachment.tracksReady, /observer failed/);
  attachment.detach();
  await setImmediate();
  assert.deepEqual(events, ['select', 'retire', 'leave']);
});

test('selected Web SDK client renews its own live audience token once and fences a detached reply', async t => {
  const responses = [];
  const tokens = [];
  const r = await selectedReceiver(t, () => false, () => {
    const response = Promise.withResolvers();
    responses.push(response);
    return response.promise;
  });
  r.sdk.renewToken = async token => tokens.push(token);
  await attachPublishedPair(r);
  r.emit('token-privilege-will-expire');
  r.emit('token-privilege-will-expire');
  await setImmediate();
  assert.equal(responses.length, 1);
  responses[0].resolve('renewed-audience');
  await setImmediate();
  assert.deepEqual(tokens, ['renewed-audience']);
  assert.equal(r.losses(), 0);
  r.emit('token-privilege-will-expire');
  await setImmediate();
  r.attachment.detach();
  responses[1].resolve('stale-audience');
  await setImmediate();
  assert.deepEqual(tokens, ['renewed-audience']);
});

test('an audience renewal refusal keeps healthy tracks and retries the selected SDK client', async t => {
  const outcomes = [];
  const r = await selectedReceiver(t, () => false, async () => 'replacement', ok => outcomes.push(ok));
  await attachPublishedPair(r);
  r.sdk.renewToken = async () => { throw new Error('synthetic refusal'); };
  r.emit('token-privilege-will-expire');
  await setImmediate();
  assert.deepEqual(outcomes, [false]);
  assert.equal(r.losses(), 0);
  assert.equal(r.attachment.tracksPresent(), true);
  r.sdk.renewToken = async () => {};
  r.attachment.retryRenewal();
  await setImmediate();
  assert.deepEqual(outcomes, [false, true]);
  assert.equal(r.closes(), 0);
});

for (const opening of [true, false]) {
  for (const delay of [0, 100]) {
    test('selected receiver survives a ' + delay + 'ms reconnect during ' + (opening ? 'opening' : 'playback'), async t => {
      const r = await selectedReceiver(t, () => opening);
      await attachPublishedPair(r);
      await r.attachment.authorize({ gesture: false });
      r.sdk.connectionState = 'RECONNECTING';
      r.emit('connection-state-change', 'RECONNECTING');
      assert.deepEqual(r.interruptions, ['reconnecting']);
      assert.equal(r.attachment.tracksPresent(), false);
      if (delay) await setTimeout(delay);
      r.sdk.connectionState = 'CONNECTED';
      r.emit('connection-state-change', 'CONNECTED');
      await setImmediate();
      assert.equal(r.closes(), 0);
      assert.equal(r.losses(), 0);
      assert.equal(r.attachment.tracksPresent(), true);
    });
  }
}

for (const ms of [1200, 1700]) {
  test('visible opening qualifies on a fresh frame at ' + ms + 'ms', async t => {
    const r = await selectedReceiver(t);
    await attachPublishedPair(r);
    r.video.play = async () => {
      r.video.paused = false;
      globalThis.setTimeout(() => r.video.frames++, ms);
    };
    assert.equal(await r.attachment.authorize({ gesture: false }), binding.proof);
    assert.equal(r.closes(), 0);
  });
}

test('opening can receive the second track at 4.6 seconds', async t => {
  const r = await selectedReceiver(t);
  const ready = r.attachment.authorize({ gesture: false });
  void ready.catch(() => {});
  r.sdk.remoteUsers = [{ uid: 20, hasAudio: true, hasVideo: true }];
  r.finishJoin();
  await setImmediate();
  r.pending.get('audio')();
  await setTimeout(4600);
  r.pending.get('video')();
  assert.equal(await ready, binding.proof);
  assert.equal(r.losses(), 0);
});

for (const loss of ['reconnect timeout', 'disconnected', 'expired']) {
  test('released receiver leaves once on ' + loss, async t => {
    const r = await selectedReceiver(t, () => false);
    await attachPublishedPair(r);
    if (loss === 'reconnect timeout') {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      r.sdk.connectionState = 'RECONNECTING';
      r.emit('connection-state-change', 'RECONNECTING');
      t.mock.timers.tick(7999);
      assert.equal(r.losses(), 0);
      t.mock.timers.tick(1);
    } else if (loss === 'disconnected') {
      r.sdk.connectionState = 'DISCONNECTED';
      r.emit('connection-state-change', 'DISCONNECTED');
    } else r.emit('token-privilege-did-expire');
    await setImmediate();
    assert.equal(r.attachment.tracksPresent(), false);
    assert.equal(r.losses(), 1);
    assert.equal(r.closes(), 1);
  });
}

for (const reason of ['TOKEN_EXPIRE', 'UID_BANNED', 'SERVER_ERROR', undefined, 'NETWORK_ERROR']) {
  test('opening classifies the selected disconnect reason ' + reason, async t => {
    const r = await selectedReceiver(t, () => true);
    await attachPublishedPair(r);
    r.emit('connection-state-change', 'DISCONNECTED', 'CONNECTED', reason);
    assert.deepEqual(r.reasons, [reason === 'NETWORK_ERROR' ? 'rtc-connection-interrupted' :
      reason === 'TOKEN_EXPIRE' ? 'rtc-credentials-expired' : undefined]);
  });
}
