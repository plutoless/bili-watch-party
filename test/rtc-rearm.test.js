import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import test, { mock } from 'node:test';
import { runInNewContext } from 'node:vm';

import { createRtcRoomOpening } from '../src/rtc-room-opening.js';
import { createRtcOpeningPlayer } from '../public/player.js';
import { createRtcReceiver } from '../public/rtc-receiver.js';

const roles = ['host', 'visitor'];
const admitted = () => true;

function createElement() {
  return Object.assign(new EventTarget(), {
    hidden: false, paused: true, readyState: 2, srcObject: null, frames: 0,
    async play() { this.paused = false; this.frames++; },
    pause() { this.paused = true; },
    getVideoPlaybackQuality() { return { totalVideoFrames: this.frames, droppedVideoFrames: 0 }; },
  });
}

function harness() {
  let now = 0;
  let opening;
  const events = [], seats = {};
  let nextUid = 2;
  const room = { id: 'synthetic', attempt: 1, status: 'ready', mediaPublic: false, duration: 15 };
  // The exact room controller consumes an inert owned publisher here. The browsers
  // use the actual product receiver but the SDK joins and playback are modeled.
  const adapter = {
    successor() { return adapter; },
    prepare(scope) {
      let cleanup, spent = false;
      events.push(['prepare', scope]);
      return {
        prepared: Promise.resolve(),
        bind() {
          const uid = nextUid++;
          return { scope, receiverId: String(uid), proof: 'proof-' + uid, rtc: { publisher: 1, uid } };
        },
        verify: (_role, binding, proof) => binding.scope === scope && proof === binding.proof,
        supportsPlaybackControl: () => true,
        control(op, target, current) {
          assert(current());
          events.push([op, scope]);
          return { event: 'controlled', pts: target?.pts ?? 0, playing: op === 'resume' };
        },
        release(grant) {
          assert.equal(grant.scope, scope);
          assert(grant.isCurrent());
          assert.deepEqual(grant.origin, { frame: 0, sample: 0 });
          events.push(['release', scope]);
          spent = true;
          return { scope, frame: 0, sample: 0 };
        },
        retire(exact) {
          assert.equal(exact, scope);
          events.push(['exact-retire', scope, spent]);
          cleanup = 'exact-retire';
          return true;
        },
        snapshot: () => ({ spent, cleanup }),
        resourcesClosed: () => !!cleanup,
      };
    },
  };
  const file = new URL(import.meta.url).pathname;
  // Reuse the exact local descriptor identity primitive for the trusted source model.
  const source = file;
  function makeSeat(role, tab = new Map()) {
    const elements = new Map(), clients = [], calls = [];
    let holdReply;
    const document = { hidden: false, getElementById(id) {
      if (!elements.has(id)) elements.set(id, createElement());
      return elements.get(id);
    } };
    globalThis.document = document;
    const receiver = createRtcReceiver({ audio: createElement(), mediaStream: track => ({ track }),
      loadSdk: () => ({ disableLogUpload() {}, createClient() {
        const join = Promise.withResolvers();
        const listeners = new Map();
        let uid;
        const client = {
          connectionState: 'CONNECTING',
          remoteUsers: [],
          on(event, listener) { listeners.set(event, listener); },
          off(event) { listeners.delete(event); },
          async setClientRole() {},
          join(_app, _channel, _token, requested) {
            uid = requested;
            return join.promise;
          },
          async subscribe(user, type) {
            assert.equal(user.uid, 1);
            const native = Object.assign(new EventTarget(), { readyState: 'live', muted: false });
            user[type + 'Track'] = { getMediaStreamTrack: () => native, stop() {} };
          },
          async leave() { client.left = true; },
        };
        clients.push({ client, lose() {
          client.connectionState = 'DISCONNECTED';
          listeners.get('connection-state-change')?.('DISCONNECTED');
        }, finish() {
          client.connectionState = 'CONNECTED';
          client.remoteUsers = [{ uid: 1, hasAudio: true, hasVideo: true }];
          join.resolve(uid);
        } });
        return client;
      } }),
    });
    const window = new EventTarget();
    const makePlayer = runInNewContext('(' + createRtcOpeningPlayer.toString() + ')', {
      document, window, crypto: { randomUUID }, AbortSignal, AbortController,
      sessionStorage: { getItem: k => tab.get(k), setItem: (k, value) => tab.set(k, value),
        removeItem: k => tab.delete(k) },
      async fetch(_url, { body }) {
        const command = JSON.parse(body);
        const update = opening.update(command, role, admitted);
        const result = update instanceof Promise ? await update : update;
        calls.push({ action: command.action, scope: command.scope, conflict: result.conflict });
        const held = command.action === holdReply?.action && holdReply;
        if (held) holdReply = undefined;
        return { ok: !result.conflict, status: result.conflict ? 409 : 200,
          json: async () => {
            const view = structuredClone(result.state);
            if (held) await held.promise;
            return view;
          } };
      },
    });
    return { player: makePlayer({ roomPath: '/api/rooms/synthetic', role, receiver }),
      clients, calls, elements, tab, window, hold(action) {
        const held = holdReply = { action, ...Promise.withResolvers() };
        return held.resolve;
      } };
  }
  for (const role of roles) seats[role] = makeSeat(role);
  globalThis.document = { hidden: false, getElementById: () => seats.host.elements.get('video') ?? createElement() };
  const { playerId } = seats.host.player.beginApproval();
  opening = createRtcRoomOpening({ room, currentRoom: () => room, source, adapter, clock: () => now,
    host: { playerId, identity: 'host', isAdmitted: admitted } });
  return {
    seats, events, opening,
    now: () => now,
    reload(role) {
      const previous = seats[role];
      previous.window.dispatchEvent(new Event('pagehide'));
      seats[role] = makeSeat(role, previous.tab);
      return previous;
    },
    async advance(ms) { now += ms; mock.timers.tick(ms); await setImmediate(); },
    async poll() { roles.forEach(role => seats[role].player.load(15)); await setImmediate(); },
    async finish(index, settling = roles) {
      settling.forEach(role => seats[role].clients[index].finish());
      await setImmediate();
      await this.advance(20);
    },
    async close() {
      roles.forEach(role => {
        seats[role].player.stop();
        seats[role].clients.forEach(row => row.finish());
      });
      await opening.retire();
      await setImmediate();
    },
  };
}

async function run(check) {
  mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness();
  try {
    await h.poll();
    await h.poll();
    for (const role of roles) assert.equal(h.seats[role].clients.length, 1);
    await check(h);
  } finally {
    await h.close();
    mock.timers.reset();
  }
}

test('expired joins cannot keep one approval from releasing on fresh dual Ready', async () => {
  await run(async h => {
    await h.advance(5000);
    assert.equal(h.events[1][0], 'exact-retire');
    assert.equal(h.events[1][2], false);
    await h.poll();
    await h.poll();
    assert.deepEqual(h.events.map(row => row[0]), ['prepare', 'exact-retire', 'prepare']);
    assert.notEqual(h.events[0][1].generation, h.events[2][1].generation);
    assert(roles.every(role => h.seats[role].clients.length === 2));
    await h.finish(1);
    assert.equal(h.events[3][0], 'release');
    assert.equal(h.events[3][1], h.events[2][1]);
    await h.finish(0);
    assert(roles.every(role => h.seats[role].clients[0].client.left));
    assert(roles.every(role => h.seats[role].calls.filter(row => row.action === 'ready').length === 1));
    assert.deepEqual(h.events.map(row => row[0]), ['prepare', 'exact-retire', 'prepare', 'release']);
  });
});

test('Cancel during exact expiry supersedes a held Observe and prevents a successor', async () => {
  await run(async h => {
    const host = h.seats.host;
    const resumeObserve = host.hold('observe');
    await h.poll();
    await h.advance(5000);
    host.elements.get('play').dispatchEvent(new Event('click'));
    await setImmediate();
    assert.equal(host.calls.at(-1).action, 'pause');
    assert.equal(host.calls.at(-1).conflict, false);
    resumeObserve();
    await h.poll();
    await h.finish(0);
    await h.poll();
    assert(roles.every(role => h.seats[role].clients.length === 1));
    assert(roles.every(role => h.seats[role].calls.every(row => row.action !== 'ready')));
    assert.deepEqual(h.events.map(row => row[0]), ['prepare', 'exact-retire']);
    assert.equal(host.elements.get('playback-status').textContent, '播放已停止。');
  });
});

test('a Ready reply from before Cancel cannot restore the waiting page', async () => {
  await run(async h => {
    const host = h.seats.host;
    const resumeReady = host.hold('ready');
    await h.finish(0, ['host']);
    assert.equal(host.calls.at(-1).action, 'ready');
    assert.equal(host.calls.at(-1).conflict, false);
    host.elements.get('play').dispatchEvent(new Event('click'));
    await h.poll();
    resumeReady();
    await h.finish(0, ['visitor']);
    assert.notEqual(host.elements.get('playback-status').textContent, '等待双方准备播放。');
    await h.poll();
    assert.equal(host.elements.get('playback-status').textContent, '播放已停止。');
    assert.deepEqual(h.events.map(row => row[0]), ['prepare', 'exact-retire']);
    assert(h.seats.visitor.calls.every(row => row.action !== 'ready'));
  });
});

test('successive expiries keep at most two unclosed SDK clients per seat', async () => {
  await run(async h => {
    for (let count = 0; count < 3; count++) {
      await h.advance(5000);
      await h.poll();
      await h.poll();
    }
    assert(roles.every(role => h.seats[role].clients.length === 2));
    assert(h.events.every(row => row[0] !== 'release'));
    await h.finish(0);
    await h.poll();
    assert(roles.every(role => h.seats[role].clients.length === 3 && h.seats[role].clients[0].client.left));
    assert(roles.every(role => h.seats[role].calls.every(row => row.action !== 'ready')));
  });
});

test('the released UI holds both published receivers on Pause and rejoins a refreshed seat while paused', async () => {
  await run(async h => {
    await h.finish(0);
    await h.poll();
    assert.deepEqual(h.events.map(row => row[0]), ['prepare', 'release']);
    h.seats.host.elements.get('play').dispatchEvent(new Event('click'));
    await h.poll();
    assert.equal(h.seats.host.elements.get('play').textContent, '播放');
    assert(roles.every(role => !h.seats[role].clients[0].client.left));

    for (const role of roles) {
      const previous = h.reload(role);
      await h.poll();
      await h.poll();
      assert.equal(h.seats[role].calls[0].action, 'recover');
      assert(previous.clients[0].client.left);
      await h.finish(0, [role]);
      assert.equal(h.seats[role].elements.get('playback-status').textContent, '播放已暂停。');
      assert(h.seats[role].elements.get('video').paused);
      assert(h.seats[role].calls.every(row => row.action !== 'ready'));
    }

    h.seats.host.elements.get('play').dispatchEvent(new Event('click'));
    await h.poll();
    await h.poll();
    assert(roles.every(role => !h.seats[role].elements.get('video').paused));
    h.seats.visitor.clients[0].lose();
    await h.poll();
    await h.poll();
    await h.finish(1, ['visitor']);
    assert(h.seats.visitor.clients[0].client.left);
    assert(!h.seats.host.clients[0].client.left);
    assert(roles.every(role => h.seats[role].calls.every(row => row.action !== 'ready')));
    assert.deepEqual(h.events.map(row => row[0]), ['prepare', 'release', 'pause', 'resume']);
  });
});
