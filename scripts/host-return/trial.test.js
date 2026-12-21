import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createRtcMedia } from '../../src/rtc-media.js';
import { createHostTrial } from './exchange.js';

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

import { hostPublisher } from './host.js';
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

import { startServer } from '../../src/server.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
