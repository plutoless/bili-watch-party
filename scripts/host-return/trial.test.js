import { bufferStatus, positionPlayer } from './position.js';
import { createSourceVideoTrack } from './source.js';
import { sendControl } from './control.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createRtcMedia } from '../../src/rtc-media.js';
import { createHostTrial } from './exchange.js';
import { hostPublisher } from './host.js';
import { startServer } from '../../src/server.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchSeat } from './seat.js';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

test('the custom video track receives the Web SDK 720p_2 fields directly', () => {
  const input = { kind: 'video' };
  const track = createSourceVideoTrack({
    createCustomVideoTrack({ mediaStreamTrack, optimizationMode, width, height, frameRate, bitrateMin, bitrateMax }) {
      assert.equal(optimizationMode, 'detail');
      assert.equal(mediaStreamTrack, input);
      return { width, height, frameRate, bitrateMin, bitrateMax };
    },
  }, input);
  assert.deepEqual(track, { width: 1280, height: 720, frameRate: 30, bitrateMin: 120, bitrateMax: 2000 });
});

const id = randomUUID(), binding = randomUUID(), lease = randomUUID();
const source = { path: import.meta.filename, duration: 111 };
const owner = { roomId: id, attempt: 1, binding, lease };
const grant = uid => ({ app: 'app', channel: 'trial', uid, token: 'secret' + uid });
function trial(t) {
  let current = true, losses = 0;
  const publisher = createHostTrial({
    grant: grant(10), audience: [11,12,13].map(uid => ({ ...grant(uid), publisher: 10 })),
    expiresAt: Date.now() + 180000, renew: async () => { throw Error('expired'); },
  });
  const poll = fields => publisher.poll({ ...owner, current: () => current, ...fields });
  const media = createRtcMedia({ clockNow: Date.now }, { publisher });
  const open = () => media.prepare({ ...owner, revision: randomUUID(), source,
    isCurrent: () => true, onLoss: () => losses++ });
  const first = poll();
  const pub = open();
  t.after(() => pub.retire(false));
  const reply = (cmd, fields) => poll({ reply: { publication: cmd.publication, lease, seq: cmd.seq, ...fields } });
  return { first, poll, pub, reply, replace: () => current = false, losses: () => losses };
}

test('only the leased host receives the publish grant, and both seats have separate proofs', async t => {
  const { first, poll, pub, reply } = trial(t);
  const prepare = await first;
  assert.equal(prepare.kind, 'prepare');
  assert.deepEqual(prepare.grant, grant(10));
  for (const fields of [{ lease: randomUUID() }, { binding: randomUUID() }, { attempt: 2 }, { roomId: randomUUID() }]) {
    assert.equal(await poll(fields), null);
  }
  const release = reply(prepare, { kind: 'prepared' });
  await pub.prepared;
  const h = pub.bind('host', () => true), g = pub.bind('guest', () => true);
  assert.notEqual(h.rtc.uid, g.rtc.uid);
  assert.equal(h.rtc.publisher, prepare.grant.uid);
  assert.equal(g.rtc.publisher, h.rtc.publisher);
  assert.equal(pub.verify('guest', h, h.proof), false);
  assert.equal(pub.verify('host', h, h.proof), true);
  assert.ok(!JSON.stringify([h,g]).includes('secret10'));
  const started = pub.release(() => true, () => true);
  const command = await release;
  assert.equal(command.kind, 'release');
  void reply(command, { kind: 'started' });
  assert.equal(await started, true);
});

test('a delayed release cannot revive a cancelled page or confirm its shutdown', async t => {
  const { first, pub, reply } = trial(t);
  const release = reply(await first, { kind: 'prepared' });
  await pub.prepared;
  const started = pub.release(() => true, () => true);
  const cmd = await release;
  assert.equal(await pub.retire(false), false);
  assert.equal(await reply(cmd, { kind: 'started' }), null);
  assert.equal(await started, false);
});

test('a paused seek is tied to its original operation, stale replies never land', async t => {
  const { first, pub, reply, poll } = trial(t);
  const release = reply(await first, { kind: 'prepared' });
  await pub.prepared;
  const started = pub.release(() => true, () => true);
  const cmd = await release;
  const next = reply(cmd, { kind: 'started' });
  assert.ok(await started);
  const operation = { roomId: id, publication: pub.id, commandId: randomUUID(), action: 'seek',
    binding: randomUUID(), position: 35, playing: false };
  const applied = pub.controls.execute(operation, () => true);
  const seek = await next;
  assert.equal(seek.binding, undefined);
  assert.equal(seek.playing, false);
  assert.equal(await reply(cmd, { kind: 'started' }), null);
  assert.deepEqual(await poll(), seek);
  void reply(seek, { kind: 'applied', commandId: operation.commandId, position: 35, playing: false });
  const receipt = await applied;
  assert.equal(receipt.operation, operation);
  assert.equal(receipt.outcome, 'applied');
  assert.equal(receipt.playing, false);
});

test('replacement of a host page interrupts both seats, receiver replacement alone does not', async t => {
  const { first, pub, reply, losses, replace } = trial(t);
  const next = reply(await first, { kind: 'prepared' });
  await pub.prepared;
  const h = pub.bind('host', () => true);
  const g = pub.bind('guest', () => true);
  const r = pub.bind('host', () => true);
  assert.notEqual(h.rtc.uid, r.rtc.uid);
  assert.equal(pub.verify('guest', g, g.proof), true);
  assert.equal(losses(), 0);
  replace();
  assert.equal(await next, null);
  assert.equal(losses(), 1);
  assert.equal(pub.verify('guest', g, g.proof), false);
});

test('neutral publish, retry, pause and paused seek leave one sender and no local preview', async () => {
  const events = [];
  const sender = hostPublisher({
    async publish() { events.push('neutral'); }, async play() { events.push('play'); },
    pause() { events.push('pause'); }, async seek(target) { events.push(target); },
    get position() { return 24; }, close() { events.push('close'); },
  });
  const command = (seq, kind, extra = {}) => ({ lease, publication: id, seq, kind, ...extra });
  const prepare = command(1, 'prepare', { grant: grant(10) });
  assert.equal((await sender.handle(prepare)).kind, 'prepared');
  assert.deepEqual(events, ['neutral']);
  const release = command(2, 'release');
  const [a,b] = await Promise.all([sender.handle(release), sender.handle(release)]);
  assert.equal(a.kind, 'started');
  assert.deepEqual(a,b);
  await assert.rejects(sender.handle(command(2, 'play')));
  await assert.rejects(sender.handle({ ...release, lease: randomUUID() }));
  await sender.handle(command(3, 'pause', { commandId: id }));
  const seek = command(4, 'seek', { target: 24, playing: false, commandId: randomUUID() });
  const applied = await sender.handle(seek);
  assert.equal(applied.playing, false);
  assert.deepEqual(await sender.handle(seek), applied);
  await sender.close();
  await sender.close();
  assert.deepEqual(events, ['neutral','play','pause','pause',24,'close']);
  await assert.rejects(sender.handle(command(5,'play')));
});

test('the private poll checks the Management link, current page and import attempt', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'trial-'));
  const app = await startServer({ dataDir, port: 0, rtcMedia: {},
    importVideo: async ({ output }) => { await writeFile(output, 'fixture'); return 110; },
    hostPoll: async request => ({ authorized: request.current() }),
  });
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true }); });
  const post = (path, token, body) => fetch(app.origin + '/api/rooms' + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { Origin: app.origin, 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
  });
  const room = await (await post('', '', { requestId: randomUUID(), url: 'https://www.bilibili.com/video/BV1TDyazeEuY' })).json();
  const host = room.managementLink.split('#')[1], guest = room.viewingLink.split('#')[1];
  const open = async token => (await post('/' + room.id + '/open', token,
    { tabId: randomUUID(), pageId: randomUUID(), generation: 1, takeover: true })).json();
  const h = await open(host), g = await open(guest);
  const poll = (token, seat) => post('/' + room.id + '/playback', token,
    { action: 'trial-poll', binding: seat.binding, attempt: seat.attempt, lease });
  assert.equal((await poll(guest,g)).status, 403);
  assert.equal((await poll(host,{ ...h, attempt: h.attempt + 1 })).status, 409);
  assert.deepEqual(await (await poll(host,h)).json(), { authorized: true });
  await open(host);
  assert.equal((await poll(host,h)).status, 409);
});

test('a host permission denial never produces a release', async t => {
  const { first, pub, reply, losses } = trial(t);
  const prep = await first;
  assert.equal(await reply(prep, { kind: 'failed' }), null);
  await assert.rejects(pub.prepared);
  assert.equal(losses(), 1);
  assert.throws(() => pub.bind('guest', () => true));
});

test('registration, release and renewal respect a single publisher lease', async t => {
  let renew;
  const publisher = createHostTrial({ grant: grant(10), audience: [], expiresAt: Date.now()+10000,
    renew: async () => { throw Error('unavailable'); } });
  const current = () => true;
  const poll = fields => publisher.poll({ ...owner, current, ...fields });
  assert.equal((await poll({ register: true })).kind, 'registered');
  const first = poll();
  const media = createRtcMedia({ clockNow: Date.now }, { publisher,
    schedule: (callback, ms) => { if (ms < 6000) renew = callback; return () => {}; } });
  let failed;
  const pub = media.prepare({ ...owner, source, revision: id, isCurrent: current, onLoss: error => failed = error });
  t.after(() => pub.retire(false));
  const send = (c, kind) => poll({ reply: { seq:c.seq, publication:pub.id, lease, kind } });
  const second = send(await first,'prepared');
  await pub.prepared;
  const ok = pub.release(current,current);
  void send(await second,'started');
  assert.equal(await ok, true);
  await renew();
  assert.equal(failed.code, 'rtc-service');
});

test('a lost source interrupts an outstanding idle poll without confirming retirement', async t => {
  const { first, pub, reply, losses } = trial(t);
  const next = reply(await first, { kind: 'prepared' });
  await pub.prepared;
  const ok = pub.release(() => true, () => true);
  const release = await next;
  const idle = reply(release, { kind: 'started' });
  await ok;
  await reply(release, { kind: 'lost' });
  assert.equal(losses(), 1);
  assert.equal(await idle, null);
  assert.equal(pub.resourcesClosed(), false);
});

test('silent disappearance during playback revokes the publisher even with a current host seat', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { first, pub, reply, losses } = trial(t);
  const next = reply(await first, { kind: 'prepared' });
  await pub.prepared;
  const ok = pub.release(() => true, () => true);
  const release = await next;
  const idle = reply(release, { kind: 'started' });
  await ok;
  t.mock.timers.tick(1000);
  await idle;
  t.mock.timers.tick(8000);
  assert.equal(losses(), 1);
  assert.throws(() => pub.bind('guest', () => true));
});

test('wrong seek position or command identity cannot confirm a new timeline', async t => {
  const { first, pub, reply } = trial(t);
  const next = reply(await first, { kind: 'prepared' });
  await pub.prepared;
  const ok = pub.release(() => true, () => true);
  const operation = { roomId: id, publication: pub.id, commandId: randomUUID(), action: 'seek', position: 35, playing: false };
  const seek = reply(await next, { kind: 'started' });
  await ok;
  const applied = pub.controls.execute(operation, () => true);
  void reply(await seek, { kind: 'applied', commandId: operation.commandId, position: 5, playing: false });
  assert.equal((await applied).outcome, 'unconfirmed');
});

test('receiver-only loss replaces H without closing P, while readiness loss withdraws the proof', async () => {
  let callbacks, detached = 0, interrupted = 0;
  const requests = [];
  const receiver = { attach(options) {
    callbacks = options;
    return { tracksReady: Promise.resolve(), authorize: async () => options.binding.proof,
      detach: () => detached++, tracksPresent: () => true };
  } };
  const view = proof => ({ id, attempt: 1, playback: { publication: id, revision: id, receiver: { proof } } });
  let opening = true;
  const seat = watchSeat({ receiver, video: {}, opening: () => opening,
    post: async (action, body) => { requests.push(body); return view('second'); },
    interrupted: () => interrupted++ });
  await seat.connect(view('first'));
  await seat.ready();
  opening = false;
  await callbacks.onLoss();
  assert.equal(detached, 1);
  assert.equal(callbacks.binding.proof, 'second');
  assert.equal(interrupted, 0);
  assert.deepEqual(requests.map(r => r.action), ['ready', 'lost']);
  opening = true;
  await seat.ready();
  await callbacks.onInterruption();
  assert.equal(requests.at(-1).action, 'media-pending');
  assert.equal(requests.at(-1).proof, 'second');
  assert.equal(interrupted, 1);
  await assert.rejects(seat.ready());
});

test('trial grants are short, channel-bound and restrict publishing to audio/video on P', () => {
  const { AccessToken2 } = createRequire(import.meta.url)('agora-token/src/AccessToken2');
  const channel = 'bwp-trial-' + 'a'.repeat(32);
  const result = spawnSync(process.execPath, [join(import.meta.dirname, 'sign.cjs')], {
    encoding: 'utf8', input: JSON.stringify({ channel, uid: 171 }),
    env: { AGORA_APP_ID: 'a'.repeat(32), AGORA_APP_CERTIFICATE: 'b'.repeat(32) },
  });
  assert.equal(result.status, 0);
  const { grant, audience } = JSON.parse(result.stdout);
  for (const rtc of [grant, ...audience]) {
    const decoded = new AccessToken2();
    assert.ok(decoded.from_string(rtc.token));
    assert.equal(decoded.expire, 300);
    assert.equal(decoded.services.length, 1);
    const [service] = decoded.services;
    assert.equal(String(service.__channel_name), channel);
    assert.equal(String(service.__uid), String(rtc.uid));
    assert.deepEqual(Object.keys(service.__privileges), rtc.uid === 171 ? ['1','2','3'] : ['1']);
  }
});

test('Pause and Continue use the current Room revision, not a local audience element', async () => {
  const sent = [];
  let phase = 'playing', revision = binding;
  const post = async (path, body) => {
    sent.push([path, body]);
    if (path === 'presence') return { playback: { phase, publication: id, control: { revision } } };
    return { playback: { phase, publication: id, control: { pending: body.action } } };
  };
  await sendControl(post, id, 'pause');
  assert.equal(sent[1][0], 'playback');
  assert.equal(sent[1][1].action, 'pause');
  assert.equal(sent[1][1].controlRevision, binding);
  assert.equal(sent[1][1].publication, id);
  assert.ok(sent[1][1].commandId);
  await assert.rejects(sendControl(post, randomUUID(), 'pause'));
  await assert.rejects(sendControl(post, id, 'play'));
  assert.equal(sent.filter(([route]) => route === 'playback').length, 1);
  phase = 'paused';
  revision = randomUUID();
  await sendControl(post, id, 'play');
  assert.equal(sent.at(-1)[1].controlRevision, revision);
  assert.equal(sent.at(-1)[1].action, 'play');
  assert.notEqual(sent.at(-1)[1].commandId, sent[1][1].commandId);
});

test('Continue without a muted buffer reloads before returning to the held position', async () => {
  const lifetime = new AbortController();
  const actions = [];
  class Player extends EventTarget {
    readyState = 0;
    load() { actions.push('load'); }
    set currentTime(value) {
      actions.push(value);
      this.readyState = 2;
      this.dispatchEvent(new Event('seeked'));
    }
  }
  const player = new Player();
  const pending = positionPlayer(player, 84.575, true, lifetime.signal);
  assert.deepEqual(actions, ['load']);
  player.dispatchEvent(new Event('loadeddata'));
  await pending;
  await positionPlayer(player, 82, false, lifetime.signal);
  assert.deepEqual(actions, ['load', 84.575, 82]);
});

test('retiring a paused source cancels reload without applying a late seek', async () => {
  const lifetime = new AbortController();
  const player = new EventTarget();
  player.load = () => {};
  const pending = positionPlayer(player, 84.575, true, lifetime.signal);
  lifetime.abort();
  await assert.rejects(pending, /Source no longer available/);
  player.dispatchEvent(new Event('loadeddata'));
  await Promise.resolve();
  assert.equal(player.currentTime, undefined);
});

test('a buffered Continue preserves the held position without reopening the source', async () => {
  const player = Object.assign(new EventTarget(), {
    muted: true, readyState: 4, currentTime: 30,
    buffered: { length: 1, start: () => 0, end: () => 90 },
    load() { throw Error('A new request would discard buffered media'); },
  });
  await positionPlayer(player, 30, true, new AbortController().signal);
  assert.equal(player.currentTime, 30);
});

test('a buffered Seek reuses a later range but a gap or exact end needs a reset', async () => {
  class Player extends EventTarget {
    muted = true;
    loads = 0;
    readyState = 4;
    buffered = { length: 2, start: i => [0, 75][i], end: i => [35, 90][i] };
    load() { this.loads++; this.dispatchEvent(new Event('loadeddata')); }
    set currentTime(value) { this.position = value; this.dispatchEvent(new Event('seeked')); }
    get currentTime() { return this.position ?? 30; }
  }
  for (const [target, loads] of [[80, 0], [75, 0], [35, 1], [60, 1], [90, 1]]) {
    const player = new Player();
    await positionPlayer(player, target, true, new AbortController().signal);
    assert.equal(player.currentTime, target);
    assert.equal(player.loads, loads);
  }
});

test('control evidence distinguishes missing ranges from a known buffer miss', () => {
  assert.equal(bufferStatus(undefined, 80), 'unknown');
  assert.equal(bufferStatus([], 80), 'unbuffered');
  assert.equal(bufferStatus([[0, 35], [75, 90]], 80), 'buffered');
  assert.equal(bufferStatus([[0, 35], [75, 90]], 60), 'unbuffered');
  assert.equal(bufferStatus([[0, 90]], undefined), 'unknown');
});
