import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createSharing } from '../public/live-sharing.js';

class Track extends EventEmitter {
  constructor(kind) { super(); this.kind = kind; this.readyState = 'live'; }
  addEventListener(...args) { this.once(...args); }
  stop() { this.readyState = 'ended'; }
  clone() { return new Track(this.kind); }
}

function fixture(t) {
  const requests = [], clients = [];
  let state, reply = { present: false };
  const custom = ({ mediaStreamTrack }) => ({ track: mediaStreamTrack, close() { mediaStreamTrack.stop(); } });
  const sdk = {
    disableLogUpload() {}, createCustomAudioTrack: custom, createCustomVideoTrack: custom,
    createClient() {
      const client = Object.assign(new EventEmitter(), {
        remoteUsers: [], sent: new Set(), async join() {}, async leave() { this.left = true; },
        async publish(track) {
          if (this.failVideo && track.track.kind === 'video') throw Error();
          this.sent.add(track.track);
        },
        async unpublish(track) { this.sent.delete(track.track); },
        async subscribe() {},
      });
      clients.push(client);
      return client;
    },
  };
  const sharing = createSharing({
    capture: async constraints => {
      requests.push(constraints);
      if (reply.deny) throw Error();
      const track = reply.pending ? await reply.pending : new Track(constraints.audio ? 'audio' : 'video');
      return { getTracks: () => [track] };
    },
    load: async () => sdk,
    exchange: async () => { if (reply.status) throw reply; return reply; },
    change: next => { state = next; },
  });
  t.after(() => sharing.close());
  return { sharing, requests, clients, state: () => state,
    async sync(next) { reply = next; await sharing.sync(); await setImmediate(); } };
}

test('capture is explicit, cancelable and independent of live transport and the other seat', async t => {
  const { sharing, sync, state, requests, clients } = fixture(t);
  await sync({ present: false });
  assert.deepEqual(requests, []);
  await sharing.toggle('video');
  const preview = state().video;
  assert.ok(preview);
  assert.equal(state().status, '搭档入座后能看到你');
  await sync({ deny: true });
  await sharing.toggle('audio');
  assert.equal(state().audio, undefined);
  const gate = Promise.withResolvers();
  await sync({ pending: gate.promise });
  const late = sharing.toggle('audio');
  await sharing.toggle('audio');
  const cancelled = new Track('audio');
  gate.resolve(cancelled);
  await late;
  assert.equal(cancelled.readyState, 'ended');
  await sync({ present: false });
  await sharing.toggle('audio');
  assert.equal(state().status, '搭档入座后能看到和听到你');
  const mic = state().audio;
  assert.equal(requests.length, 4);
  assert.ok(requests[0].video && !requests[0].audio);
  assert.ok(requests.slice(1).every(c => c.audio.echoCancellation && !c.video));
  const grant = channel => ({ present: true, channel, grant: { channel, uid: 1 } });
  await sync(grant('first'));
  assert.deepEqual([...clients[0].sent].map(track => track.kind), ['audio','video']);
  await sync({ reset: 'first' });
  assert.ok(clients[0].left);
  assert.ok([...clients[0].sent].every(track => track.readyState === 'ended'));
  assert.equal(state().video, preview);
  await sync(grant('second'));
  await sharing.toggle('video');
  await setImmediate();
  assert.equal(preview.readyState, 'ended');
  assert.equal(state().audio, mic);
  clients[1].failVideo = true;
  await sharing.toggle('video');
  await setImmediate();
  assert.equal([...clients[1].sent].filter(track => track.readyState === 'live').length, 1);
  await sync({ status: 409 });
  assert.equal(state().audio, mic);
  assert.equal(clients[1].left, true);
  await sync(grant('third'));
  assert.equal(requests.length, 5);
  await sync({ status: 403 });
  assert.equal(mic.readyState, 'ended');
  assert.equal(state().video, undefined);
  assert.equal(clients[2].left, true);
});

test('two independent seats exchange current tracks, rotate without recapture and reject late grants', async t => {
  const channels = new Map();
  const custom = ({ mediaStreamTrack: track }) => ({ track, close() { track.stop(); } });
  function participant(uid) {
    const requests = [];
    let state, result;
    const sdk = {
      disableLogUpload() {}, createCustomAudioTrack: custom, createCustomVideoTrack: custom,
      createClient() {
        return Object.assign(new EventEmitter(), {
          users: new Map(), sent: new Map(),
          get remoteUsers() { return []; },
          async join(_app, channel) {
            if (!channels.has(channel)) channels.set(channel, new Map());
            this.users = channels.get(channel);
            this.users.set(uid, this);
            for (const [other, client] of this.users) {
              if (other === uid) continue;
              for (const kind of client.sent.keys()) this.emit('user-published', { uid: other }, kind);
            }
          },
          async publish({ track }) {
            this.sent.set(track.kind, track);
            for (const client of this.users.values()) client.emit('user-published', { uid }, track.kind);
          },
          async subscribe(user, kind) {
            const track = this.users.get(user.uid).sent.get(kind);
            user[kind + 'Track'] = { getMediaStreamTrack: () => track };
          },
          async unpublish({ track }) {
            this.sent.delete(track.kind);
            for (const client of this.users.values()) client.emit('user-unpublished', { uid }, track.kind);
          },
          async leave() {
            this.users.delete(uid);
            for (const client of this.users.values()) client.emit('user-left', { uid });
          },
        });
      },
    };
    const sharing = createSharing({
      change: value => { state = value; }, load: async () => sdk, exchange: async () => result,
      capture: async constraints => {
        const kind = constraints.video ? 'video' : 'audio';
        requests.push(kind);
        return { getTracks: () => [new Track(kind)] };
      },
    });
    t.after(sharing.close);
    return { requests, state: () => state, ...sharing,
      async connect(channel) {
        result = typeof channel === 'string' ? { channel, grant: { channel, uid } } : channel;
        await sharing.sync();
        await setImmediate();
      } };
  }
  const host = participant(1), guest = participant(2);
  await host.toggle('audio');
  await host.toggle('video');
  const preview = host.state().video;
  await host.connect('a');
  await guest.connect('a');
  assert.deepEqual(guest.requests, []);
  assert.equal(guest.state().remote.video.readyState, 'live');
  await guest.toggle('audio');
  await guest.toggle('video');
  await setImmediate();
  assert.equal(host.state().remote.audio.readyState, 'live');
  const old = guest.state().remote.audio;
  await host.connect({ reset: 'a' });
  assert.equal(old.readyState, 'ended');
  const replacement = participant(2);
  await replacement.connect('b');
  await host.connect('b');
  assert.equal(host.state().video, preview);
  assert.deepEqual(host.requests, ['audio','video']);
  assert.deepEqual(replacement.requests, []);
  assert.equal(replacement.state().remote.audio.readyState, 'live');
  assert.equal(replacement.state().remote.video.readyState, 'live');
  assert.deepEqual(guest.state().remote, {});
  assert.deepEqual(host.state().remote, {});
  const late = Promise.withResolvers();
  const attempt = guest.connect(late.promise);
  guest.close();
  late.resolve({ channel: 'b', grant: { channel: 'b', uid: 2 } });
  await attempt;
  assert.deepEqual(guest.state().remote, {});
  assert.equal(guest.state().audio, undefined);
  assert.equal(channels.get('b').size, 2);
  await host.connect({ channel: 'b', leaseMs: 0 });
  assert.equal(host.state().audio.readyState, 'live');
  assert.deepEqual(replacement.state().remote, {});
});
