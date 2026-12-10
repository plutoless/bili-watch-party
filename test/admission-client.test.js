import { issueEnrollment } from './host-enrollment-fixture.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { startServer } from '../src/server.js';

const source = (await readFile(new URL('../public/app.js', import.meta.url), 'utf8')).replace(/^(?:import|export) .*\n/gm, '');
const pending = requestId => ({ state: 'pending', requestId });
const importing = { state: 'approved', room: { status: 'preparing', attempt: 1, mediaUrl: null } };
const ready = { state: 'approved', room: { status: 'ready', mediaUrl: '/media/synthetic.mp4' } };

function visitorPage(transport, {
  path = '/invite/synthetic', hash = 'initial', transportClock = AbortSignal, createRtcReceiver, presentation,
} = {}) {
  const elements = new Map();
  const timers = new Map();
  const requests = [];
  const loads = [];
  const window = new EventTarget();
  const location = { pathname: path, hash: '#' + hash };
  let now = 0;
  let historyWrites = 0;
  const element = id => {
    if (!elements.has(id)) elements.set(id, Object.assign(new EventTarget(), {
      dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, closest: () => ({ before() {} }),
    }));
    return elements.get(id);
  };
  const document = Object.assign(new EventTarget(), {
    getElementById: element,
    querySelector(selector) { return presentation && selector === 'meta[name="watch-web-candidate"]' ? {} : null; },
  });
  const workflow = runInNewContext(source + (presentation ? '\n({ startRoom, performRoomAction });' : ''), {
    window, location, navigator: {}, document, presentation,
    history: { replaceState() { historyWrites++; location.hash = ''; } },
    performance: { now: () => now }, AbortController, AbortSignal: transportClock,
    crypto: { randomUUID }, createRtcReceiver,
    createPageFullscreen() { return {}; },
    createPlayer() { return { stop() {}, load: url => loads.push(url) }; },
    setTimeout(fn, delay) {
      const key = Symbol();
      timers.set(key, { fn, at: now + delay });
      return key;
    },
    clearTimeout(key) { timers.delete(key); },
    fetch(path, options) {
      const record = { path, options, at: now, reply: Promise.withResolvers() };
      requests.push(record);
      return transport ? transport(record) : record.reply.promise;
    },
  });
  return {
    element, requests, loads, location, act: workflow?.performRoomAction, start: workflow?.startRoom,
    dispose: workflow?.startRoom(presentation),
    pageEvent(type) { window.dispatchEvent(Object.assign(new Event(type), { persisted: true })); },
    get historyWrites() { return historyWrites; },
    get delays() { return [...timers.values()].map(timer => timer.at - now); },
    async reply(index, body, status = 200) {
      requests[index].reply.resolve(new Response(JSON.stringify(body), { status }));
      await turn();
    },
    async tick() {
      const [key, timer] = [...timers].sort(([, a], [, b]) => a.at - b.at)[0];
      timers.delete(key);
      now = timer.at;
      timer.fn();
      await turn();
    },
    async replace(token) {
      if (token !== undefined) location.hash = token ? '#' + token : '';
      window.dispatchEvent(new Event('hashchange'));
      await turn();
    },
  };
}

test('disposed candidate legacy Room commands cannot repaint or displace a current command', async t => {
  for (const status of [200, 401]) await t.test(String(status), async () => {
    const presentation = { show() {}, hide() {} };
    const page = visitorPage(undefined, { path: '/rooms/synthetic', presentation });
    const room = { id: 'synthetic', status: 'ready', title: 'Current Room', requests: [] };
    const button = page.element('generate-invite');
    await page.reply(0, room);
    button.dispatchEvent(new Event('click'));
    assert.equal(button.disabled, true);
    page.dispose();
    const stop = page.start(presentation);
    await page.reply(2, room);
    button.dispatchEvent(new Event('click'));
    assert.match(page.requests[3].path, /\/invitation$/);
    await page.reply(1, { ...room, title: 'Retired response' }, status);
    assert.equal(page.element('title').textContent, 'Current Room');
    assert.equal(page.element('signin').hidden, true);
    assert.equal(button.disabled, true);
    assert.deepEqual(page.delays, []);
    await page.reply(3, { ...room, title: 'Accepted response' });
    assert.equal(page.element('title').textContent, 'Accepted response');
    assert.equal(button.disabled, false);
    stop();
  });
});

test('a restored candidate publishes reconnecting before presence returns and remounts with its own loader', async () => {
  const views = [];
  const attachments = [];
  const openingAuthorization = Promise.withResolvers();
  const previousAuthorization = Promise.withResolvers();
  const newAuthorization = Promise.withResolvers();
  const makePresentation = () => ({ show: view => views.push(view), hide() {}, video: {}, loadSdk() {} });
  const presentation = makePresentation();
  const page = visitorPage(undefined, {
    path: '/rooms/synthetic', presentation,
    createRtcReceiver() {
      return {
        canAttach: () => true,
        attach({ loadSdk, video }) {
          const authorization = [openingAuthorization.promise, previousAuthorization.promise, newAuthorization.promise][attachments.length];
          const attachment = { loadSdk, video, detached: false };
          attachments.push(attachment);
          return {
            tracksReady: Promise.resolve(), tracksPresent: () => true,
            authorize: () => authorization,
            detach() { attachment.detached = true; },
          };
        },
      };
    },
  });
  const scope = { roomId: 'synthetic', attempt: 1, epoch: randomUUID(), version: 0, generation: randomUUID() };
  const room = { id: scope.roomId, role: 'guest', status: 'ready', attempt: 1, binding: randomUUID(),
    presence: { host: true, guest: true }, playback: {
      phase: 'playing', revision: scope.epoch, publication: scope.generation, receiving: true,
      seats: { host: 'ready', guest: 'ready' }, receiver: { scope, proof: randomUUID() },
    } };
  await page.reply(0, room);
  openingAuthorization.reject(new DOMException('Gesture required', 'NotAllowedError'));
  await turn();
  assert.equal(views.at(-1).feedback, '浏览器需要你允许播放。');
  assert.equal(views.at(-1).hasVideo, true);
  page.pageEvent('pagehide');
  assert.equal(attachments[0].detached, true);
  assert.equal(page.requests.length, 1, 'live teardown does not send a playback command');
  page.pageEvent('pageshow');
  assert.match(page.requests[1].path, /\/presence$/);
  assert.equal(views.at(-1).hasVideo, false);
  assert.equal(views.at(-1).feedback, '正在重新连接…');
  const playback = { ...room.playback, phase: 'paused' };
  await page.reply(1, { ...room, playback });
  assert.equal(views.at(-1).label, '已暂停');
  assert.equal(attachments[1].loadSdk, presentation.loadSdk);
  assert.equal(views.at(-1).actions.allow, 'enabled');
  page.act('allow');
  page.dispose();
  const next = makePresentation();
  const stop = page.start(next);
  await page.reply(2, room);
  assert.equal(attachments[1].detached, true);
  assert.equal(attachments[2].loadSdk, next.loadSdk);
  assert.equal(attachments[2].video, next.video);
  const reconnecting = views.at(-1);
  assert.equal(reconnecting.feedback, '正在尝试本机播放…');
  previousAuthorization.resolve();
  await turn();
  assert.equal(views.at(-1), reconnecting);
  newAuthorization.resolve();
  await turn();
  assert.equal(views.at(-1).feedback, '');
  assert.equal(views.at(-1).hasVideo, true);
  stop();
});

test('the candidate Room projects role actions and fences stale Ready after host cancellation', async () => {
  const scope = { roomId: randomUUID(), attempt: 1, epoch: randomUUID(), version: 0, generation: randomUUID() };
  const room = { id: scope.roomId, attempt: 1, status: 'ready', title: 'Synthetic feature',
    partTitle: 'First part', duration: 30, presence: { host: true, guest: true } };
  function opening(role, phase, fields) {
    return { ...room, role, playback: { revision: scope.epoch, phase, ...fields } };
  }
  function page(role, blocked) {
    const views = [];
    const authorization = Promise.withResolvers();
    const proof = randomUUID();
    const binding = randomUUID();
    const video = {};
    const loadSdk = () => {};
    let detaches = 0;
    const client = visitorPage(undefined, {
      path: '/rooms/' + room.id,
      presentation: { show: view => views.push(view), hide() {}, video, loadSdk },
      createRtcReceiver() {
        return {
          canAttach: () => true,
          attach(selected) {
            assert.equal(selected.loadSdk, loadSdk);
            assert.equal(selected.video, video);
            assert.equal(selected.binding.proof, proof);
            assert.equal(selected.scope.generation, scope.generation);
            return {
              tracksReady: Promise.resolve(),
              tracksPresent: () => true,
              authorize({ gesture }) {
                if (blocked && !gesture) throw new DOMException('Gesture required', 'NotAllowedError');
                return authorization.promise;
              },
              detach() { detaches++; },
            };
          },
        };
      },
    });
    return { client, authorization, binding, proof, role, get view() { return views.at(-1); },
      get detaches() { return detaches; } };
  }
  const host = page('host', false);
  const guest = page('guest', true);
  for (const page of [host, guest]) {
    const receiving = opening(page.role, 'receiving', {
      seats: { host: 'confirmed', guest: 'confirmed' }, canCancel: true,
      publication: scope.generation, receiver: { scope, proof: page.proof },
    });
    await page.client.reply(0, { ...receiving, binding: page.binding });
    assert.equal(page.view.role, page.role);
    assert.equal(page.view.detail, 'First part');
    assert.equal(page.view.hasVideo, true);
    assert.equal(page.view.actions.cancel, page.role === 'host' ? 'enabled' : undefined);
    assert.equal(page.view.actions.allow, page.role === 'guest' ? 'enabled' : undefined);
  }
  guest.client.act('cancel');
  assert.equal(guest.client.requests.length, 1);
  await guest.client.tick();
  assert.deepEqual(JSON.parse(guest.client.requests[1].options.body), {
    action: 'permission-pending', revision: scope.epoch, publication: scope.generation,
    proof: guest.proof, binding: guest.binding,
  });

  host.client.act('cancel');
  assert.equal(host.view.actions.cancel, 'disabled');
  assert.deepEqual(JSON.parse(host.client.requests[1].options.body), {
    action: 'cancel', revision: scope.epoch, binding: host.binding,
  });
  await host.client.reply(1, opening('host', 'waiting', {
    revision: randomUUID(), seats: { host: 'idle', guest: 'idle' }, failure: 'cancelled',
  }));
  host.authorization.resolve();
  await turn();
  assert.equal(host.detaches, 1);
  assert.equal(host.view.hasVideo, false);
  assert.equal(host.view.feedback, '已取消开播。');
  await host.client.tick();
  assert.equal(host.client.requests[2].path, '/api/rooms/' + room.id + '/presence');
  await host.client.reply(2, opening('host', 'waiting', {
    seats: { host: 'idle', guest: 'idle' }, unsupportedSource: true,
  }));
  assert.equal(host.view.status, 'ready');
  assert.match(host.view.feedback, /不符合当前 RTC 播放配置/);
  assert.equal(host.view.actions.confirm, undefined);
  assert.equal(host.view.actions.retry, undefined);
});

test('candidate host controls use the latest publication and current control revision', async () => {
  const views = [];
  const client = visitorPage(undefined, {
    path: '/rooms/synthetic',
    presentation: { show: view => views.push(view), hide() {} },
  });
  const binding = randomUUID();
  const room = { id: randomUUID(), role: 'host', status: 'ready', duration: 30,
    presence: { host: true, guest: false }, binding };
  const revision = randomUUID();
  const publication = randomUUID();
  const playback = { revision, publication, phase: 'paused', seats: { host: 'ready', guest: 'idle' },
    control: { revision: randomUUID(), position: 12 } };
  await client.reply(0, { ...room, playback });
  assert.equal(views.at(-1).phase, 'viewing');
  assert.equal(views.at(-1).label, '已暂停');
  assert.equal(views.at(-1).position, 12);
  assert.equal(views.at(-1).actions.play, 'enabled');

  client.act('seek', 8.5);
  const { commandId, ...seek } = JSON.parse(client.requests[1].options.body);
  assert.match(commandId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(seek, { action: 'seek', position: 8.5, publication, controlRevision: playback.control.revision, binding });
  assert.equal(views.at(-1).actions.seek, 'disabled');
  const control = { revision: randomUUID(), position: 8.5 };
  await client.reply(1, { ...room, playback: { ...playback, control } });
  assert.equal(views.at(-1).position, 8.5);
  client.act('play');
  const play = JSON.parse(client.requests[2].options.body);
  assert.equal(play.action, 'play');
  assert.equal(play.controlRevision, control.revision);
  assert.notEqual(play.commandId, commandId);
});

test('paired opening keeps the local permission action through a replacement publication', async () => {
  function page(role, blocked) {
    const gestures = [];
    const client = visitorPage(undefined, {
      path: '/rooms/synthetic',
      createRtcReceiver: () => ({
        canAttach: () => true,
        attach() {
          return {
            tracksReady: Promise.resolve(),
            tracksPresent: () => true,
            async authorize({ gesture }) {
              gestures.push(gesture);
              if (blocked && !gesture) throw new DOMException('Playback gesture required', 'NotAllowedError');
            },
            detach() {},
          };
        },
      }),
    });
    const room = { id: randomUUID(), role, attempt: 1, status: 'ready',
      presence: { host: true, guest: true }, binding: randomUUID() };
    const revision = randomUUID();
    const seats = { host: 'confirmed', guest: 'confirmed' };
    function receiving() {
      const publication = randomUUID();
      const scope = { roomId: room.id, attempt: room.attempt, epoch: revision, version: 0, generation: publication };
      return { ...room, playback: { revision, phase: 'receiving', publication, seats,
        receiver: { scope, proof: randomUUID() } } };
    }
    return { client, gestures, room, revision, seats, receiving };
  }
  const host = page('host', false);
  const guest = page('guest', true);
  await host.client.reply(0, host.receiving());
  const first = guest.receiving();
  await guest.client.reply(0, first);
  assert.equal(host.client.element('allow-opening').hidden, true);
  assert.equal(guest.client.element('allow-opening').hidden, false);
  await host.client.tick();
  assert.equal(JSON.parse(host.client.requests[1].options.body).action, 'ready');
  await guest.client.tick();
  const pending = JSON.parse(guest.client.requests[1].options.body);
  assert.equal(pending.action, 'permission-pending');
  assert.equal(pending.publication, first.playback.publication);
  await guest.client.reply(1, { ...guest.room, playback: {
    revision: guest.revision, phase: 'waiting', failure: 'window', retiring: true, seats: guest.seats,
  } });
  assert.equal(guest.client.element('allow-opening').hidden, false);
  assert.equal(guest.client.element('allow-opening').disabled, true);
  await guest.client.tick();
  const replacement = guest.receiving();
  await guest.client.reply(2, replacement);
  assert.equal(guest.client.element('confirm-opening').hidden, true);
  assert.equal(guest.client.element('allow-opening').disabled, false);
  await guest.client.tick();
  const renewedWait = JSON.parse(guest.client.requests[3].options.body);
  assert.equal(renewedWait.action, 'permission-pending');
  assert.equal(renewedWait.publication, replacement.playback.publication);
  guest.client.element('allow-opening').dispatchEvent(new Event('click'));
  await turn();
  await guest.client.tick();
  assert.deepEqual(guest.gestures, [false, true]);
  assert.equal(guest.client.element('allow-opening').hidden, true);
  const report = JSON.parse(guest.client.requests[4].options.body);
  assert.equal(report.action, 'ready');
  assert.equal(report.publication, replacement.playback.publication);
});

test('paused RTC rejoin authorizes locally and keeps the receiver through Play', async () => {
  const attached = [];
  const gestures = [];
  const autoplay = Promise.withResolvers();
  const tracksReady = Promise.withResolvers();
  const client = visitorPage(undefined, {
    path: '/rooms/synthetic',
    createRtcReceiver: () => ({
      canAttach: () => true,
      attach({ opening }) {
        assert.equal(opening(), false);
        attached.push(opening);
        return {
          tracksReady: tracksReady.promise,
          tracksPresent: () => true,
          async authorize({ gesture }) {
            gestures.push(gesture);
            if (!gesture) await autoplay.promise;
          },
          detach() { attached.pop(); },
        };
      },
    }),
  });
  const room = { id: randomUUID(), role: 'guest', attempt: 1, status: 'ready',
    presence: { host: true, guest: true }, binding: randomUUID() };
  const revision = randomUUID();
  const publication = randomUUID();
  const scope = { roomId: room.id, attempt: room.attempt, epoch: revision, version: 0, generation: publication };
  const playback = { revision, phase: 'paused', publication, seats: { host: 'ready', guest: 'ready' },
    receiving: true, receiver: { scope, proof: randomUUID() }, control: { revision: randomUUID(), position: 12 } };
  await client.reply(0, { ...room, playback });
  assert.equal(client.element('status').textContent, '已暂停');
  assert.equal(client.element('rtc-controls').hidden, true);
  assert.equal(attached.length, 1);
  assert.equal(client.element('allow-opening').hidden, true);
  assert.equal(client.element('presence-status').textContent, '正在重新连接…');
  tracksReady.resolve();
  await turn();
  await client.tick();
  assert.match(client.requests[1].path, /\/presence$/);
  await client.reply(1, { ...room, playback });
  assert.equal(client.element('status').textContent, '已暂停');
  assert.equal(client.element('presence-status').textContent, '');
  assert.equal(attached.length, 1);
  autoplay.reject(new DOMException('Playback gesture required', 'NotAllowedError'));
  await turn();
  assert.equal(client.element('allow-opening').hidden, false);
  client.element('allow-opening').dispatchEvent(new Event('click'));
  await turn();
  assert.equal(client.element('allow-opening').hidden, true);
  await client.tick();
  assert.match(client.requests[2].path, /\/presence$/);
  await client.reply(2, { ...room, playback: { ...playback, phase: 'playing',
    control: { ...playback.control, revision: randomUUID() } } });
  assert.equal(attached.length, 1);
  assert.deepEqual(gestures, [false, true]);
});

test('RTC closing view polls for confirmation and stops polling when closure is unconfirmed', async () => {
  const client = visitorPage(undefined, { path: '/rooms/synthetic' });
  const room = { id: randomUUID(), title: 'Synthetic', role: 'guest', status: 'ready', binding: randomUUID() };
  await client.reply(0, { ...room, playbackTerminal: 'ending' });
  assert.equal(client.element('status').textContent, '正在结束房间…');
  assert.equal(client.element('rtc-controls').hidden, true);
  await client.tick();
  assert.match(client.requests[1].path, /\/presence$/);
  await client.reply(1, { ...room, playbackTerminal: 'end-unconfirmed' });
  assert.equal(client.element('status').textContent, '房间已关闭访问，尚无法确认播放器已停止。');
  assert.deepEqual(client.delays, []);
});

test('parked Room shows the saved time and requires an explicit host Resume', async () => {
  const createRtcReceiver = () => ({ prime: async () => {} });
  const host = visitorPage(undefined, { path: '/rooms/synthetic', createRtcReceiver });
  const guest = visitorPage(undefined, { path: '/rooms/synthetic' });
  const room = { id: randomUUID(), status: 'ready', title: 'Synthetic', duration: 120,
    presence: { host: true, guest: true } };
  const playback = { revision: randomUUID(), phase: 'parked', savedPosition: 67, seats: { host: 'idle', guest: 'idle' } };
  const binding = randomUUID();
  await host.reply(0, { ...room, role: 'host', binding, playback: { ...playback, canResume: true } });
  await guest.reply(0, { ...room, role: 'guest', binding: randomUUID(), playback });
  assert.equal(guest.element('confirm-opening').hidden, true);
  assert.match(guest.element('presence-status').textContent, /1:07.*等待房主继续/);
  assert.equal(host.element('confirm-opening').textContent, '从 1:07 继续');
  assert.equal(host.requests.length, 1);
  host.element('confirm-opening').dispatchEvent(new Event('click'));
  assert.deepEqual(JSON.parse(host.requests[1].options.body), { binding, action: 'resume', revision: playback.revision });
  await host.reply(1, { ...room, role: 'host', playback: { phase: 'expired' } });
  assert.equal(host.element('room-opening-actions').hidden, true);
  assert.match(host.element('status').textContent, /续播期限已过/);
  assert.deepEqual(host.delays, []);
});

test('candidate Room Resume uses the current parked revision and authorizes only the fresh publication', async () => {
  const views = [];
  const attachments = [];
  const primed = [];
  const oldAuthorization = Promise.withResolvers();
  const video = {};
  const loadSdk = () => {};
  const host = visitorPage(undefined, {
    path: '/rooms/synthetic',
    presentation: { show: view => views.push(view), hide() {}, video, loadSdk },
    createRtcReceiver() {
      return {
        canAttach: () => true,
        async prime(element) { primed.push(element); },
        attach(options) {
          const attachment = { options, detached: false };
          attachments.push(attachment);
          return {
            tracksReady: Promise.resolve(),
            tracksPresent: () => true,
            authorize: () => attachments.length === 1 ? oldAuthorization.promise : Promise.resolve(),
            detach() { attachment.detached = true; },
          };
        },
      };
    },
  });
  const binding = randomUUID();
  const room = { id: 'synthetic', role: 'host', status: 'ready', title: 'Synthetic', attempt: 1, duration: 120,
    presence: { host: true, guest: true } };
  const project = (epoch, generation) => ({
    scope: { roomId: room.id, attempt: room.attempt, version: 0, epoch, generation }, proof: randomUUID(),
  });
  const old = project(randomUUID(), randomUUID());
  await host.reply(0, { ...room, binding, playback: {
    phase: 'playing', revision: old.scope.epoch, publication: old.scope.generation,
    seats: { host: 'ready', guest: 'ready' }, receiving: true, receiver: old,
  } });
  assert.equal(views.at(-1).hasVideo, true);

  const revision = randomUUID();
  const seats = { host: 'idle', guest: 'idle' };
  await host.tick();
  await host.reply(1, { ...room, playback: { phase: 'parking', revision, seats, retiring: true } });
  assert.equal(views.at(-1).phase, 'parking');
  assert.equal(views.at(-1).hasVideo, false);
  assert.equal(views.at(-1).actions.resume, undefined);
  assert.equal(attachments[0].detached, true);
  oldAuthorization.resolve();
  await turn();

  const parked = { phase: 'parked', revision, seats, savedPosition: 67 };
  await host.tick();
  assert.match(host.requests[2].path, /\/presence$/);
  await host.reply(2, { ...room, playback: parked });
  assert.equal(views.at(-1).feedback, '已保存进度 1:07。');
  host.act('resume');
  assert.equal(host.requests.length, 3);
  await host.tick();
  await host.reply(3, { ...room, playback: { ...parked, canResume: true } });
  assert.equal(views.at(-1).phase, 'parked');
  assert.equal(views.at(-1).openingLabel, '从 1:07 继续');
  assert.equal(views.at(-1).actions.confirm, undefined);
  host.act('resume');
  assert.deepEqual(primed, [video]);
  assert.equal(views.at(-1).actions.resume, 'disabled');
  assert.deepEqual(JSON.parse(host.requests[4].options.body), { action: 'resume', revision, binding });

  const fresh = project(randomUUID(), randomUUID());
  const receiving = { phase: 'receiving', revision: fresh.scope.epoch, publication: fresh.scope.generation,
    seats: { host: 'confirmed', guest: 'confirmed' }, savedPosition: 67 };
  await host.reply(4, { ...room, playback: { ...receiving, receiver: old } });
  assert.equal(attachments.length, 1, 'scope from the retired publication cannot attach');
  await host.tick();
  await host.reply(5, { ...room, playback: { ...receiving, receiver: fresh } });
  assert.equal(attachments.length, 2);
  assert.equal(attachments[1].options.binding.proof, fresh.proof);
  assert.equal(attachments[1].options.loadSdk, loadSdk);
  attachments[0].options.onLoss();
  await host.tick();
  assert.deepEqual(JSON.parse(host.requests[6].options.body), {
    action: 'ready', revision: fresh.scope.epoch, publication: fresh.scope.generation, proof: fresh.proof, binding,
  });
  host.dispose();
});

test('candidate guest sees the parked position and stops polling at Room expiry', async () => {
  const views = [];
  const page = visitorPage(undefined, {
    path: '/rooms/synthetic', presentation: { show: view => views.push(view), hide() {} },
  });
  const room = { id: 'synthetic', status: 'ready', role: 'guest', title: 'Synthetic',
    presence: { host: false, guest: true } };
  await page.reply(0, { ...room, binding: randomUUID(), playback: {
    phase: 'parked', revision: randomUUID(), seats: { host: 'idle', guest: 'idle' }, savedPosition: 67,
  } });
  assert.equal(views.at(-1).phase, 'parked');
  assert.equal(views.at(-1).feedback, '已保存进度 1:07，等待房主继续。');
  assert.equal(views.at(-1).actions.resume, undefined);
  assert.equal(views.at(-1).actions.confirm, undefined);
  page.act('resume');
  assert.equal(page.requests.length, 1);
  await page.tick();
  assert.match(page.requests[1].path, /\/presence$/);
  await page.reply(1, { ...room, playback: { phase: 'expired' } });
  assert.equal(views.at(-1).phase, 'terminal');
  assert.equal(views.at(-1).status, 'room-expired');
  assert.equal(views.at(-1).role, 'guest');
  assert.equal(views.at(-1).title, 'Synthetic');
  assert.equal(views.at(-1).actions, undefined);
  assert.deepEqual(page.delays, []);
  page.dispose();
});

test('a stalled old join cannot delay the new invitation or render on late success', async () => {
  const page = visitorPage();
  await page.reply(0, pending('first-request'));
  await page.tick();
  const old = page.requests[1];
  assert.match(old.path, /\/join$/);
  await page.replace('replacement');
  assert.equal(page.requests.length, 3, 'submit the replacement without waiting for the stalled GET');
  assert.equal(old.options.signal.aborted, true);
  const replacement = page.requests[2];
  assert.equal(replacement.at, old.at);
  assert.equal(replacement.options.method, 'POST');
  assert.equal(replacement.options.credentials, 'include');
  assert.equal(JSON.parse(replacement.options.body).token, 'replacement');

  // A transport/body can settle after cancellation. Only the successor owns the page.
  await page.reply(1, ready);
  assert.deepEqual(page.loads, []);
  assert.equal(page.location.hash, '#replacement');
  assert.deepEqual(page.delays, []);
  await page.reply(2, importing);
  assert.equal(page.historyWrites, 2);
  assert.equal(page.element('status').dataset.status, 'waiting');
  await page.tick();
  assert.match(page.requests[3].path, /\/join$/);
  await page.reply(3, importing);
  assert.deepEqual(page.delays, [1500], 'the current visitor retains the original polling cadence');
});

test('successive replacements wait for POST headers and discard the obsolete body', async () => {
  const page = visitorPage();
  const body = Promise.withResolvers();
  let bodyRead = false;
  page.requests[0].reply.resolve({ ok: true, status: 200, json() {
    bodyRead = true;
    return body.promise;
  } });
  await turn();
  assert.equal(bodyRead, true);
  await page.replace('second');
  assert.equal(page.requests[0].options.signal.aborted, true);
  await page.replace('third');
  assert.equal(page.requests.length, 2, 'the second POST still owns its cookie headers');
  assert.equal(page.requests[1].options.signal.aborted, false);
  body.resolve(ready);
  await turn();
  assert.deepEqual(page.loads, []);
  assert.deepEqual(page.delays, []);
  assert.equal(page.location.hash, '#third');
  assert.equal(page.historyWrites, 0);
  let obsoleteBodyRead = false;
  page.requests[1].reply.resolve({ ok: true, status: 200, json() {
    obsoleteBodyRead = true;
    return ready;
  } });
  await turn();
  assert.equal(page.requests[1].options.signal.aborted, true);
  assert.equal(obsoleteBodyRead, false);
  assert.equal(page.requests[2].options.signal.aborted, false);
  assert.equal(JSON.parse(page.requests[2].options.body).token, 'third');
  await page.reply(2, importing);
  assert.equal(page.element('status').dataset.status, 'waiting');
  assert.equal(page.historyWrites, 1);
  assert.deepEqual(page.delays, [1500]);
});

test('only the latest invitation proceeds when old POST headers time out or fail', async t => {
  for (const mode of ['deadline', 'error']) await t.test(mode, async () => {
    const deadlines = [];
    const transportClock = {
      any: signals => AbortSignal.any(signals),
      timeout(ms) {
        assert.equal(ms, 12_000);
        const controller = new AbortController();
        deadlines.push(controller);
        return controller.signal;
      },
    };
    const page = visitorPage(record => {
      const signal = record.options.signal;
      signal.addEventListener('abort', () => record.reply.reject(signal.reason), { once: true });
      return record.reply.promise;
    }, { transportClock });
    await page.replace('second');
    await page.replace('third');
    assert.equal(page.requests.length, 1);
    assert.equal(page.requests[0].options.signal.aborted, false);
    const timeout = new DOMException('fixture deadline', 'TimeoutError');
    if (mode === 'deadline') deadlines[0].abort(timeout);
    else page.requests[0].reply.reject(new TypeError('fixture transport error'));
    await turn();
    if (mode === 'deadline') assert.equal(page.requests[0].options.signal.reason, timeout);
    assert.equal(page.requests.length, 2);
    assert.equal(JSON.parse(page.requests[1].options.body).token, 'third');
    assert.equal(page.requests[1].options.signal.aborted, false);
    assert.equal(page.element('room-error').textContent, undefined);
    assert.deepEqual(page.delays, []);
    assert.equal(page.historyWrites, 0);

    page.requests[1].reply.reject(new TypeError('current transport error'));
    await turn();
    assert.ok(page.element('room-error').textContent);
    assert.deepEqual(page.delays, [2000]);
    await page.tick();
    assert.equal(JSON.parse(page.requests[2].options.body).token, 'third');
    await page.reply(2, { state: 'expired' });
    assert.equal(page.historyWrites, 1);
    assert.equal(page.element('status').dataset.status, 'expired');
    assert.deepEqual(page.delays, []);
  });
});

test('a changed fragment protects history even before hashchange is delivered', async () => {
  const page = visitorPage();
  page.location.hash = '#replacement';
  await page.reply(0, ready);
  assert.equal(page.location.hash, '#replacement');
  assert.equal(page.historyWrites, 0);
  assert.deepEqual(page.loads, []);
  assert.deepEqual(page.delays, []);
  await page.replace();
  assert.equal(JSON.parse(page.requests[1].options.body).token, 'replacement');
  await page.reply(1, pending('next-request'));
  await page.replace();
  assert.equal(page.requests.length, 2, 'a queued duplicate hashchange cannot start another request');
  assert.deepEqual(page.delays, [1500]);
});

for (const method of ['POST', 'GET']) {
  for (const stage of ['headers', 'body']) {
    test(`returning to the same hash replaces a retired join after ${method} ${stage}`, async () => {
      const page = visitorPage();
      if (method === 'GET') {
        await page.reply(0, pending('first-request'));
        await page.tick();
      }
      const old = page.requests.at(-1);
      const count = page.requests.length;
      const hash = page.location.hash;
      const historyWrites = page.historyWrites;
      const body = Promise.withResolvers();
      if (stage === 'body') {
        const reading = Promise.withResolvers();
        old.reply.resolve({ ok: true, status: 200, json() {
          reading.resolve();
          return body.promise;
        } });
        await reading.promise;
      }

      // Settle the old request while B is visible, then return before either hashchange dispatches.
      page.location.hash = '#other';
      if (stage === 'headers') old.reply.resolve(new Response(JSON.stringify(ready)));
      else body.resolve(ready);
      await turn();
      assert.equal(page.historyWrites, historyWrites);
      assert.deepEqual(page.loads, []);
      assert.deepEqual(page.delays, []);
      page.location.hash = hash;
      await page.replace();
      await page.replace();

      assert.equal(page.requests.length, count + 1, 'the retired owner cannot swallow the returning hash');
      assert.equal(old.options.signal.aborted, true);
      const successor = page.requests.at(-1);
      assert.equal(successor.options.method ?? 'GET', method);
      assert.equal(successor.options.signal.aborted, false);
      await page.reply(count, pending('fresh-request'));
      assert.equal(page.element('status').dataset.status, 'pending');
      assert.match(page.element('request-code').textContent, /fresh-re/);
      assert.equal(page.historyWrites, historyWrites + (method === 'POST' ? 1 : 0));
      assert.deepEqual(page.delays, [1500]);
    });
  }
}

test('a terminal join keeps its result across duplicate hashchange events', async () => {
  const page = visitorPage();
  page.requests[0].reply.resolve(new Response(null, { status: 404 }));
  await turn();
  assert.equal(page.element('status').dataset.status, 'expired');
  await page.replace();
  assert.equal(page.requests.length, 1);
  assert.deepEqual(page.delays, []);
  await page.replace('replacement');
  assert.equal(page.requests.length, 2);
  assert.equal(JSON.parse(page.requests[1].options.body).token, 'replacement');
});

async function visitorGateway(t, beforeHeaders) {
  const dataDir = await mkdtemp(join(tmpdir(), 'admission-client-test-'));
  const gates = [];
  let app;
  let gateway;
  t.after(async () => {
    for (const pause of gates) pause.release.resolve();
    if (gateway?.listening) {
      await new Promise(resolve => {
        gateway.close(resolve);
        gateway.closeAllConnections();
      });
    }
    await app?.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  app = await startServer({ dataDir, port: 0, async importVideo({ output }) {
    await writeFile(output, 'synthetic media');
    return 5;
  } });
  const call = (path, { body, cookie } = {}) => fetch(app.origin + path, {
    method: body ? 'POST' : 'GET',
    headers: { Origin: app.origin, 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: body && JSON.stringify(body),
  });
  const host = (await call('/api/session', { body: { enrollment: issueEnrollment(dataDir) } })).headers.get('set-cookie').split(';')[0];
  const room = await (await call('/api/rooms', { cookie: host,
    body: { url: 'https://www.bilibili.com/video/BV1TDyazeEuY' } })).json();
  const roomPath = '/api/rooms/' + room.id;
  const rotate = async () => (await (await call(roomPath + '/invitation', {
    cookie: host, body: { action: 'generate' },
  })).json()).invitation.token;

  const pauses = [];
  gateway = createServer(async (req, res) => {
    try {
      const pause = pauses.shift();
      if (pause) res.once('close', pause.closed.resolve);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const upstream = await fetch(app.origin + req.url, {
        method: req.method, headers: { ...req.headers, Origin: app.origin },
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      const payload = Buffer.from(await upstream.arrayBuffer());
      const headers = Object.fromEntries(upstream.headers);
      if (pause?.beforeHeaders) {
        pause.reached.resolve(upstream.headers.get('set-cookie'));
        await pause.release.promise;
      }
      if (res.destroyed) return;
      res.writeHead(upstream.status, headers);
      if (pause && !pause.beforeHeaders) {
        res.flushHeaders();
        pause.reached.resolve();
        await pause.release.promise;
      }
      if (!res.destroyed) res.end(payload);
    } catch (error) {
      res.destroy(error);
    }
  });
  function gate(beforeHeaders) {
    const pause = { beforeHeaders, reached: Promise.withResolvers(),
      release: Promise.withResolvers(), closed: Promise.withResolvers() };
    gates.push(pause);
    pauses.push(pause);
    return pause;
  }
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');

  const api = 'http://127.0.0.1:' + gateway.address().port;
  let cookie;
  const firstGate = gate(beforeHeaders);
  const page = visitorPage(async record => {
    record.cookie = cookie;
    const response = await fetch(api + record.path, { ...record.options,
      headers: { ...record.options.headers, ...(cookie && { Cookie: cookie }) } });
    // Node has no browser cookie jar. Apply credentialed response headers before
    // handing the body to the app, as a browser does.
    assert.equal(record.options.credentials, 'include');
    const setter = response.headers.get('set-cookie');
    if (setter) cookie = setter.includes('Max-Age=0') ? undefined : setter.split(';')[0];
    return response;
  }, { path: '/invite/' + room.id, hash: room.invitation.token });
  async function until(predicate) {
    while (!await predicate()) {
      t.signal.throwIfAborted();
      await turn();
    }
  }
  return { call, room, roomPath, host, rotate, gate, page, until, firstGate, get cookie() { return cookie; } };
}

test('loopback retirement cancels a stalled GET before headers and a POST after headers', { timeout: 5000 }, async t => {
  const gateway = await visitorGateway(t, false);
  const { call, roomPath, rotate, gate, page, until, firstGate: bodyGate } = gateway;
  await bodyGate.reached.promise;
  await until(() => gateway.cookie);
  const firstCookie = gateway.cookie;
  await page.replace(await rotate());
  await bodyGate.closed.promise;
  bodyGate.release.resolve();
  await until(() => page.historyWrites === 1);
  assert.equal(page.requests[1].cookie, firstCookie, 'the old POST cookie was already accepted at headers');
  assert.notEqual(gateway.cookie, firstCookie, 'rotation and the replacement POST establish current authority');
  assert.equal(page.element('status').dataset.status, 'pending');

  const headersGate = gate(true);
  await page.tick();
  assert.match(page.requests[2].path, /\/join$/);
  const nextToken = await rotate();
  assert.match(await headersGate.reached.promise, /Max-Age=0/, 'the retired GET would clear the old cookie');
  const secondCookie = gateway.cookie;
  await page.replace(nextToken);
  await headersGate.closed.promise;
  await until(() => page.historyWrites === 2);
  headersGate.release.resolve();
  assert.equal(page.requests[3].cookie, secondCookie);
  assert.notEqual(gateway.cookie, secondCookie);
  assert.equal(page.element('status').dataset.status, 'pending');
  assert.equal((await (await call(roomPath + '/join', { cookie: gateway.cookie })).json()).state, 'pending');
  assert.deepEqual(page.loads, []);
});

for (const mode of ['return to the same invite', 'rotate after approval']) {
  test('loopback retains the committed POST before cookie headers when visitors ' + mode, { timeout: 5000 }, async t => {
    const gateway = await visitorGateway(t, true);
    const { call, room, roomPath, host, rotate, page, until, firstGate } = gateway;
    const hostView = async () => (await call(roomPath, { cookie: host })).json();
    await firstGate.reached.promise;
    const firstRequest = (await hostView()).requests[0].id;
    const approve = () => call(roomPath + '/approve', {
      cookie: host, body: { requestId: firstRequest, startPlayback: true },
    });
    if (mode === 'rotate after approval') {
      assert.equal((await approve()).status, 200);
      await page.replace(await rotate());
      await page.replace(await rotate());
      await until(async () => (await hostView()).status === 'ready');
    } else {
      await page.replace('');
      await page.replace(room.invitation.token);
    }
    assert.equal(page.requests.length, 1, 'only the original POST may run before cookie headers');
    assert.equal(page.requests[0].options.signal.aborted, false);
    assert.equal(gateway.cookie, undefined);
    assert.equal(page.historyWrites, 0);

    firstGate.release.resolve();
    await until(() => page.historyWrites === 1);
    assert.equal(page.requests.length, 2);
    assert.ok(page.requests[1].cookie, 'the newest join uses the cookie from the committed POST');
    if (mode === 'return to the same invite') {
      assert.equal((await hostView()).requests.length, 1);
      const pending = await (await call(roomPath + '/join', { cookie: gateway.cookie })).json();
      assert.equal(pending.requestId, firstRequest);
      assert.equal((await approve()).status, 200);
      await until(async () => (await hostView()).status === 'ready');
      await page.tick();
      await until(() => page.element('status').dataset.status === 'ready');
    }
    assert.equal(page.element('status').dataset.status, 'ready');
    assert.equal(page.loads.length, 1);
    assert.equal((await hostView()).occupied, true);
  });
}
