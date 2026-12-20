import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setImmediate as turn } from 'node:timers/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createRtcReceiver } from '../public/rtc-receiver.js';

const source = (await readFile(new URL('../public/app.js', import.meta.url), 'utf8')).replace(/^(?:import|export) .*\n/gm, '');
function roomPage({ path = '/rooms/synthetic', createRtcReceiver, presentation } = {}) {
  const timers = new Map();
  const requests = [];
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { querySelector: () => null });
  let now = 0;
  const location = { pathname: path };
  const storage = new Map();
  const startRoom = runInNewContext(source + '\nstartRoom', {
    window, location,
    sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    document,
    AbortSignal, crypto: { randomUUID }, createRtcReceiver,
    setTimeout(fn, delay) {
      const key = Symbol();
      timers.set(key, { fn, at: now + delay });
      return key;
    },
    clearTimeout(key) { timers.delete(key); },
    fetch(path, options) {
      const record = { path, options, reply: Promise.withResolvers() };
      requests.push(record);
      return record.reply.promise;
    },
  });
  function mount(path, presentation) {
    location.pathname = path;
    let view;
    const room = startRoom({
      video: {}, ...presentation,
      show(next) { view = next; presentation?.show?.(next); },
    });
    return { act: room.performRoomAction, dispose: room.dispose, get view() { return view; } };
  }
  const first = mount(path, presentation);
  return {
    visibility(hidden) {
      document.hidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    requests, act: first.act, dispose: first.dispose, mount,
    get view() { return first.view; },
    pageEvent(type) { window.dispatchEvent(Object.assign(new Event(type), { persisted: true })); },
    elapse(ms) { now += ms; },
    get listeners() {
      return [...getEventListeners(window, 'pageshow'), ...getEventListeners(window, 'pagehide'),
        ...getEventListeners(document, 'visibilitychange')];
    },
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
  };
}

for (const role of ['host', 'guest']) {
  test(role + ' sees the current Room preparation and only the host can choose repair', async () => {
    const page = roomPage();
    const room = { id: 'synthetic', role, status: 'ready', attempt: 1, binding: randomUUID(),
      sourceQuality: { width: 1280, height: 720 }, repair: 'offered', presence: { host: true, guest: true },
      playback: { phase: 'waiting', revision: randomUUID(), seats: { host: 'confirmed', guest: 'confirmed' },
        unsupportedSource: true, canRepair: role === 'host', error: { code: 'timing', message: '音画时间戳不兼容。' } } };
    await page.reply(0, room);
    assert.equal(page.view.sourceQuality, '1280 × 720');
    assert.equal(page.view.actions.repair, role === 'host' ? 'enabled' : undefined);
    if (role === 'guest') assert.match(page.view.feedback, /等待房主处理视频/);
    page.act('repair');
    if (role === 'host') assert.equal(JSON.parse(page.requests[1].options.body).action, 'repair');
    else { assert.equal(page.requests.length, 1); await page.tick(); }
    await page.reply(1, { ...room, status: 'preparing', repair: 'processing', processingPercent: 42,
      playback: { ...room.playback, error: undefined, canRepair: false } });
    assert.equal(page.view.label, '正在处理视频 · 42%');
    assert.equal(page.view.actions.repair, undefined);
    await page.tick();
    await page.reply(2, { ...room, repair: 'processing', status: 'preparing' });
    assert.equal(page.view.label, '正在处理视频');
    page.dispose();
  });
}

test('a restored candidate publishes reconnecting before presence returns and remounts with its own loader', async () => {
  const views = [];
  const attachments = [];
  const openingAuthorization = Promise.withResolvers();
  const previousAuthorization = Promise.withResolvers();
  const newAuthorization = Promise.withResolvers();
  const makePresentation = () => ({ show: view => views.push(view), hide() {}, video: {}, loadSdk() {} });
  const presentation = makePresentation();
  const page = roomPage({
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
  assert.deepEqual(JSON.parse(page.requests[1].options.body), { binding: room.binding });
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
  const remount = page.mount('/rooms/synthetic', next);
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
  page.pageEvent('pagehide');
  page.pageEvent('pageshow');
  assert.deepEqual(JSON.parse(page.requests[3].options.body), { binding: room.binding });
  await page.reply(3, {}, 409);
  assert.equal(views.at(-1).status, 'superseded');
  assert.equal(views.at(-1).label, '此席位已在另一个页面打开。');
  assert.deepEqual(page.delays, []);
  remount.dispose();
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
    const client = roomPage({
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
    assert.equal(page.view.seats?.host, 'confirmed');
    assert.equal(page.view.seats?.guest, 'confirmed');
    assert.equal(page.view.hasVideo, true);
    assert.equal(page.view.actions.cancel, page.role === 'host' ? 'enabled' : undefined);
    assert.equal(page.view.actions.allow, page.role === 'guest' ? 'enabled' : undefined);
  }
  guest.client.act('cancel');
  assert.equal(guest.client.requests.length, 1);
  await guest.client.tick();
  assert.deepEqual(JSON.parse(guest.client.requests[1].options.body), {
    action: 'permission-pending', revision: scope.epoch, publication: scope.generation,
    proof: guest.proof, binding: guest.binding, sequence: 2,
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
  const client = roomPage({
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
  await client.reply(2, { ...room, playback: { ...playback, control: { ...control, pending: 'play' } } });
  assert.equal(views.at(-1).position, undefined);
  assert.equal(views.at(-1).label, '操作待确认');
});

test('paired opening keeps the local permission action through a replacement publication', async () => {
  function page(role, blocked) {
    const gestures = [];
    const client = roomPage({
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
  assert.equal(host.client.view.actions.allow === undefined, true);
  assert.equal(guest.client.view.actions.allow === undefined, false);
  await host.client.tick();
  assert.equal(JSON.parse(host.client.requests[1].options.body).action, 'ready');
  await guest.client.tick();
  const pending = JSON.parse(guest.client.requests[1].options.body);
  assert.equal(pending.action, 'permission-pending');
  assert.equal(pending.publication, first.playback.publication);
  await guest.client.reply(1, { ...guest.room, playback: {
    revision: guest.revision, phase: 'waiting', failure: 'window', retiring: true, seats: guest.seats,
  } });
  assert.equal(guest.client.view.actions.allow === undefined, false);
  assert.equal(guest.client.view.actions.allow === 'disabled', true);
  await guest.client.tick();
  const replacement = guest.receiving();
  await guest.client.reply(2, replacement);
  assert.equal(guest.client.view.actions.confirm === undefined, true);
  assert.equal(guest.client.view.actions.allow === 'disabled', false);
  await guest.client.tick();
  const renewedWait = JSON.parse(guest.client.requests[3].options.body);
  assert.equal(renewedWait.action, 'permission-pending');
  assert.equal(renewedWait.publication, replacement.playback.publication);
  guest.client.act('allow');
  await turn();
  await guest.client.tick();
  assert.deepEqual(guest.gestures, [false, true]);
  assert.equal(guest.client.view.actions.allow === undefined, true);
  const report = JSON.parse(guest.client.requests[4].options.body);
  assert.equal(report.action, 'gesture-ready');
  assert.equal(report.publication, replacement.playback.publication);
  // The grant expired on the server while the live gesture report was in flight.
  await guest.client.reply(4, { ...guest.room, playbackConflict: true, playback: {
    phase: 'waiting', revision: guest.revision, seats: guest.seats, permissionSeats: ['guest'],
    permissionPublication: replacement.playback.publication,
  } }, 409);
  await guest.client.tick();
  const reconnect = JSON.parse(guest.client.requests[5].options.body);
  assert.equal(reconnect.action, 'allow');
  assert.equal(reconnect.publication, replacement.playback.publication);

});

test('paused RTC rejoin authorizes locally and keeps the receiver through Play', async () => {
  const attached = [];
  const gestures = [];
  const autoplay = Promise.withResolvers();
  const tracksReady = Promise.withResolvers();
  const client = roomPage({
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
  assert.equal(client.view.label, '已暂停');
  assert.equal(client.view.actions.play, 'enabled');
  assert.equal(attached.length, 1);
  assert.equal(client.view.actions.allow === undefined, true);
  assert.equal(client.view.feedback, '正在重新连接…');
  tracksReady.resolve();
  await turn();
  await client.tick();
  assert.match(client.requests[1].path, /\/presence$/);
  await client.reply(1, { ...room, playback: { ...playback, control: { ...playback.control, failure: 'refused' } } });
  assert.equal(client.view.label, '已暂停');
  assert.equal(client.view.feedback, '播放操作未执行。');
  assert.equal(attached.length, 1);
  autoplay.reject(new DOMException('Playback gesture required', 'NotAllowedError'));
  await turn();
  assert.equal(client.view.actions.allow === undefined, false);
  client.act('allow');
  await turn();
  assert.equal(client.view.actions.allow === undefined, true);
  await client.tick();
  assert.match(client.requests[2].path, /\/presence$/);
  await client.reply(2, { ...room, playback: { ...playback, phase: 'playing',
    control: { ...playback.control, revision: randomUUID() } } });
  assert.equal(attached.length, 1);
  assert.deepEqual(gestures, [false, true]);
});

test('RTC closing view polls for confirmation and stops polling when closure is unconfirmed', async () => {
  const client = roomPage({ path: '/rooms/synthetic' });
  const room = { id: randomUUID(), title: 'Synthetic', role: 'guest', status: 'ready', binding: randomUUID() };
  await client.reply(0, { ...room, playbackTerminal: 'ending' });
  assert.equal(client.view.label, '正在结束房间…');
  assert.equal(client.view.actions?.play === undefined, true);
  await client.tick();
  assert.match(client.requests[1].path, /\/presence$/);
  await client.reply(1, { ...room, playbackTerminal: 'end-unconfirmed' });
  assert.equal(client.view.label, '房间已关闭访问，尚无法确认播放器已停止。');
  assert.deepEqual(client.delays, []);
});

test('an expired waiting Room shows 房间已过期 on the original URL for either seat', async () => {
  for (const role of ['host', 'guest']) {
    const page = roomPage({ path: '/rooms/synthetic' });
    await page.reply(0, { id: 'synthetic', title: 'Synthetic', status: 'expired', role, presence: { host: false, guest: false }, binding: randomUUID() });
    assert.equal(page.view.phase, 'terminal');
    assert.equal(page.view.label, '房间已过期');
    assert.equal(page.view.actions, undefined);
    assert.deepEqual(page.delays, []);
  }
});

test('parked Room shows the saved time and requires an explicit host Resume', async () => {
  const createRtcReceiver = () => ({ prime: async () => {} });
  const host = roomPage({ path: '/rooms/synthetic', createRtcReceiver });
  const guest = roomPage({ path: '/rooms/synthetic' });
  const room = { id: randomUUID(), status: 'ready', title: 'Synthetic', duration: 120,
    presence: { host: true, guest: true } };
  const playback = { revision: randomUUID(), phase: 'parked', savedPosition: 67, seats: { host: 'idle', guest: 'idle' } };
  const binding = randomUUID();
  await host.reply(0, { ...room, role: 'host', binding, playback: { ...playback, canResume: true } });
  await guest.reply(0, { ...room, role: 'guest', binding: randomUUID(), playback });
  assert.equal(guest.view.actions.confirm === undefined, true);
  assert.match(guest.view.feedback, /等待房主发起续播.*双方确认/);
  assert.equal(host.view.heading, '下次接着看');
  assert.match(host.view.feedback, /双方确认/);
  assert.equal(host.view.savedPosition, 67);
  assert.equal(host.view.openingLabel, '发起续播');
  await guest.tick();
  await guest.reply(1, { ...room, role: 'guest', playback: { ...playback, phase: 'waiting',
    seats: { host: 'confirmed', guest: 'idle' } } });
  assert.match(guest.view.feedback, /房主已准备.*01:07/);
  assert.equal(guest.view.openingLabel, '确认续播');
  assert.ok(guest.view.feedback.includes(guest.view.openingLabel));
  assert.equal(host.requests.length, 1);
  host.act('resume');
  assert.deepEqual(JSON.parse(host.requests[1].options.body), { binding, action: 'resume', revision: playback.revision });
  await host.reply(1, { ...room, role: 'host', playback: { phase: 'expired' } });
  assert.equal(host.view.actions === undefined, true);
  assert.match(host.view.label, /续播期限已过/);
  assert.deepEqual(host.delays, []);
});

test('candidate Room Resume uses the current parked revision and authorizes only the fresh publication', async () => {
  const views = [];
  const attachments = [];
  const primed = [];
  const oldAuthorization = Promise.withResolvers();
  const video = {};
  const loadSdk = () => {};
  const host = roomPage({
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
  assert.equal(views.at(-1).feedback, '已保存进度 01:07。');
  host.act('resume');
  assert.equal(host.requests.length, 3);
  await host.tick();
  await host.reply(3, { ...room, playback: { ...parked, canResume: true } });
  assert.equal(views.at(-1).phase, 'parked');
  assert.equal(views.at(-1).openingLabel, '发起续播');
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
    action: 'ready', revision: fresh.scope.epoch, publication: fresh.scope.generation, proof: fresh.proof, binding, sequence: 2,
  });
  host.dispose();
});

test('candidate guest sees the parked position and stops polling at Room expiry', async () => {
  const views = [];
  const page = roomPage({
    path: '/rooms/synthetic', presentation: { show: view => views.push(view), hide() {} },
  });
  const room = { id: 'synthetic', status: 'ready', role: 'guest', title: 'Synthetic',
    presence: { host: false, guest: true } };
  await page.reply(0, { ...room, binding: randomUUID(), playback: {
    phase: 'parked', revision: randomUUID(), seats: { host: 'idle', guest: 'idle' }, savedPosition: 67,
  } });
  assert.equal(views.at(-1).phase, 'parked');
  assert.equal(views.at(-1).savedPosition, 67);
  assert.match(views.at(-1).feedback, /等待房主发起续播/);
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

for (const accepted of [true, false]) {
  test(`a delayed ${accepted ? 'accepted' : 'failed'} Pause stays in the Room that sent it`, async () => {
    const a = playingRoom('A');
    const b = playingRoom('B');
    const page = roomPage({ path: '/rooms/A' });
    await page.reply(0, a);
    page.act('pause');
    const command = page.requests[1];
    const { commandId, ...payload } = JSON.parse(command.options.body);
    assert.ok(commandId);
    assert.equal(command.options.keepalive, true, 'navigation must allow the sent Pause to finish');
    assert.deepEqual(payload, { action: 'pause', binding: a.binding, publication: a.playback.publication,
      controlRevision: a.playback.control.revision });
    page.dispose();
    assert.deepEqual(page.delays, []);
    assert.equal(command.options.signal.aborted, false);

    const next = page.mount('/rooms/B');
    assert.equal(page.requests[2].path, '/api/rooms/B/open');
    await page.reply(2, b);
    const before = next.view;
    page.elapse(100);
    assert.equal(before.title, 'B');
    assert.equal(before.status, 'playing');
    const currentA = accepted ? { ...a, playback: { ...a.playback, phase: 'paused' } } : a;
    await page.reply(1, accepted ? currentA : { error: { message: 'Rejected Pause' } }, accepted ? 200 : 409);
    page.act('pause'); // A's retired control cannot act on B.
    assert.equal(next.view.title, 'B');
    assert.equal(next.view.status, 'playing');
    assert.equal(next.view.error, '');
    assert.equal(next.view.actions.pause, 'enabled');
    assert.deepEqual(page.delays, [900]);
    await page.tick();
    assert.deepEqual(page.requests.map(r => r.path), [
      '/api/rooms/A/open', '/api/rooms/A/playback', '/api/rooms/B/open', '/api/rooms/B/presence',
    ]);
    assert.deepEqual(JSON.parse(page.requests[3].options.body), { binding: b.binding });
    next.dispose();
    const back = page.mount('/rooms/A');
    assert.equal(page.requests[4].path, '/api/rooms/A/open');
    const originalClaim = JSON.parse(page.requests[0].options.body);
    const returningClaim = JSON.parse(page.requests[4].options.body);
    assert.notEqual(returningClaim.tabId, originalClaim.tabId);
    assert.equal(returningClaim.takeover, false);
    assert.notEqual(returningClaim.pageId, originalClaim.pageId);
    assert.equal(back.view.phase, 'loading');
    await page.reply(4, currentA);
    assert.equal(back.view.title, 'A');
    assert.equal(back.view.status, accepted ? 'paused' : 'playing');
    back.dispose();
  });
}

function playingRoom(id) {
  return { id, title: id, role: 'host', status: 'ready', binding: randomUUID(),
    presence: { host: true, guest: true }, playback: { revision: randomUUID(), publication: randomUUID(),
      phase: 'playing', seats: { host: 'ready', guest: 'ready' },
      control: { revision: randomUUID(), position: 12 } } };
}

function roomMedia(id, phase, permission) {
  const room = playingRoom(id);
  room.attempt = 1;
  const scope = { roomId: id, attempt: 1, epoch: room.playback.revision, version: 0, generation: room.playback.publication };
  const rtc = { app: 'test', channel: id, uid: 21, publisher: 20, token: 'test' };
  room.playback = { ...room.playback, phase, receiving: true, receiver: { scope, proof: randomUUID(), rtc } };
  const publisher = { uid: rtc.publisher, hasVideo: true, hasAudio: true };
  const videoTrack = Object.assign(new EventTarget(), { readyState: 'live' });
  const audioTrack = Object.assign(new EventTarget(), { readyState: 'live' });
  const playing = Promise.withResolvers();
  const video = Object.assign(new EventTarget(), {
    play() { playing.resolve(); return permission; },
    pause() {},
  });
  const presentation = { video, loadSdk: () => ({
    disableLogUpload() {},
    createClient: () => ({
      connectionState: 'CONNECTED', remoteUsers: [publisher],
      on() {}, off() {}, setClientRole() {}, leave() {},
      join(_app, channel, _token, uid) { assert.equal(channel, id); return uid; },
      subscribe(user, type) {
        user[type + 'Track'] = { getMediaStreamTrack: () => type === 'video' ? videoTrack : audioTrack, stop() {} };
      },
    }),
  }) };
  return { room, presentation, playing: playing.promise, video, videoTrack, audioTrack };
}

test('a retired Room poll and media authorization cannot reach the next mounted Room', async () => {
  const permission = Promise.withResolvers();
  const a = roomMedia('A', 'receiving', permission.promise);
  const b = roomMedia('B', 'playing', Promise.resolve());
  const audios = [];
  const page = roomPage({
    path: '/rooms/A', presentation: a.presentation,
    createRtcReceiver() {
      const audio = Object.assign(new EventTarget(), { play() {}, pause() {} });
      audios.push(audio);
      return createRtcReceiver({ audio, mediaStream: track => ({ track }) });
    },
  });
  await page.reply(0, a.room);
  await a.playing;
  assert.equal(a.video.srcObject.track, a.videoTrack);
  assert.equal(audios[0].srcObject.track, a.audioTrack);
  await page.tick(); // Hold A’s media-pending reply while its authorization is pending.
  page.dispose();
  assert.deepEqual(page.listeners, []);
  assert.deepEqual(page.delays, []);
  assert.equal(a.video.srcObject, null);
  assert.equal(audios[0].srcObject, null);
  assert.equal(JSON.parse(page.requests[2].options.body).action, 'lost');
  assert.equal(page.requests[2].options.keepalive, true);

  const next = page.mount('/rooms/B', b.presentation);
  await page.reply(3, b.room);
  await b.playing;
  await turn();
  assert.equal(next.view.title, 'B');
  assert.equal(next.view.hasVideo, true);
  page.elapse(100);
  permission.resolve();
  await page.reply(1, a.room);
  assert.equal(next.view.title, 'B');
  assert.equal(next.view.status, 'playing');
  assert.equal(next.view.hasVideo, true);
  assert.equal(b.video.srcObject.track, b.videoTrack);
  assert.equal(audios[1].srcObject.track, b.audioTrack);
  assert.equal(a.video.srcObject, null);
  assert.equal(audios[0].srcObject, null);
  assert.deepEqual(page.delays, [900]);
  await page.tick();
  assert.deepEqual(page.requests.map(r => r.path), [
    '/api/rooms/A/open', '/api/rooms/A/playback', '/api/rooms/A/playback', '/api/rooms/B/open', '/api/rooms/B/presence',
  ]);
  assert.deepEqual(JSON.parse(page.requests[4].options.body), { binding: b.room.binding });
  next.dispose();
});

test('a returning Room page renders the current cause, measurements and role-specific action', async () => {
  for (const role of ['host', 'guest']) {
    for (const [code, message, observed, retryable] of [
      ['frame-rate', '播放器无法处理这段视频的帧率。', { frameRate: '24/1' }, false],
      ['resolution', '播放器无法处理这段视频的画面尺寸。', { width: 640, height: 480 }, false],
      ['missing-tracks', '该分 P 没有可用的完整音轨和画面。', undefined, false],
      ['rtc-service', '播放服务连接暂时中断。', undefined, true],
      ['unknown', '播放器未能完成准备，原因尚未确定。', undefined, true],
    ]) {
      const page = roomPage();
      const error = { code, observed, message, retryable };
      const imported = code !== 'missing-tracks';
      await page.reply(0, { id: 'synthetic', role, status: imported ? 'ready' : 'failed',
        binding: randomUUID(), presence: { host: true, guest: true }, error: imported ? null : error,
        playback: { phase: 'waiting', seats: { host: 'idle', guest: 'idle' }, error: imported ? error : undefined,
          unsupportedSource: imported && !retryable } });
      assert.equal(page.view.mood, 'puzzled');
      if (code === 'missing-tracks' && role === 'guest') assert.equal(page.view.heading, '等房主换部片。');
      assert.ok(page.view.feedback.includes(message));
      if (observed) assert.ok(page.view.feedback.includes(observed.frameRate ?? '640×480'));
      assert.ok(page.view.feedback.includes(retryable ? '重试' : '视频'));
      assert.equal(page.view.actions.confirm, role === 'host' && retryable ? 'enabled' : undefined);
      assert.equal(page.view.actions.retry, undefined);
      page.dispose();
    }
  }
});

test('a tab switch while authorizing withdraws readiness and requires a new visible frame on return', async t => {
  const attempts = [];
  let onLoss;
  let detaches = 0;
  const page = roomPage({ createRtcReceiver: () => ({
    canAttach: () => true,
    attach(options) {
      onLoss = options.onLoss;
      return { tracksReady: Promise.resolve(), tracksPresent: () => true,
        authorize() { const p = Promise.withResolvers(); attempts.push(p); return p.promise; },
        detach() { detaches++; },
      };
    },
  }) });
  t.after(page.dispose);
  const scope = { roomId: 'synthetic', attempt: 1, epoch: randomUUID(), version: 0, generation: randomUUID() };
  const room = { id: scope.roomId, role: 'host', status: 'ready', attempt: 1, binding: randomUUID(),
    presence: { host: true, guest: true }, playback: { phase: 'receiving', revision: scope.epoch,
      publication: scope.generation, seats: { host: 'confirmed', guest: 'ready' },
      receiver: { scope, proof: randomUUID() } } };
  const action = i => JSON.parse(page.requests[i].options.body).action;
  await page.reply(0, room);
  page.visibility(true);
  assert.equal(action(1), 'hidden');
  attempts[0].resolve();
  await page.reply(1, { ...room, playback: { ...room.playback, hiddenSeats: ['host'] } });
  assert.equal(attempts.length, 1);
  assert.equal(detaches, 0);
  page.visibility(false);
  assert.equal(action(2), 'visible');
  await page.reply(2, room);
  assert.equal(attempts.length, 2);
  attempts[1].resolve();
  await turn();
  await page.tick();
  assert.equal(action(3), 'ready');
  assert.equal(detaches, 0);
  await page.reply(3, room);
  onLoss();
  page.visibility(true);
  assert.equal(action(4), 'hidden');
  await page.reply(4, room);
  await page.tick();
  assert.equal(action(5), 'lost');
  assert.equal(detaches, 1);
});

test('a playback permission prompt waits for a reconnecting receiver before allowing retry', async t => {
  let live = true;
  let interrupt;
  let detaches = 0;
  const page = roomPage({ createRtcReceiver: () => ({
    canAttach: () => true,
    attach({ onInterruption }) {
      interrupt = onInterruption;
      return { tracksReady: Promise.resolve(), tracksPresent: () => live,
        async authorize({ gesture }) {
          if (!live) throw new Error('Tracks unavailable');
          if (!gesture) throw new DOMException('Allow playback', 'NotAllowedError');
        },
        detach() { detaches++; },
      };
    },
  }) });
  t.after(page.dispose);
  const scope = { roomId: 'synthetic', attempt: 1, epoch: randomUUID(), version: 0, generation: randomUUID() };
  const room = { id: scope.roomId, role: 'host', status: 'ready', attempt: 1, binding: randomUUID(),
    presence: { host: true, guest: true }, playback: { phase: 'receiving', revision: scope.epoch,
      publication: scope.generation, seats: { host: 'confirmed', guest: 'ready' },
      receiver: { scope, proof: randomUUID() } } };
  await page.reply(0, room);
  assert.equal(page.view.actions.allow, 'enabled');
  live = false;
  interrupt();
  assert.equal(page.view.actions.allow, undefined);
  page.act('allow');
  assert.equal(detaches, 0);
  live = true;
  await page.reply(1, room);
  assert.equal(page.view.actions.allow, 'enabled');
  page.act('allow');
  await turn();
  await page.tick();
  assert.equal(JSON.parse(page.requests[2].options.body).action, 'gesture-ready');
});

test('the peer sees who must allow playback and a retired receiver can request reconnection on click', async () => {
  const id = randomUUID();
  const playback = { phase: 'waiting', revision: randomUUID(), seats: { host: 'confirmed', guest: 'confirmed' },
    permissionSeats: ['guest'] };
  for (const role of ['host', 'guest']) {
    const page = roomPage({ createRtcReceiver: () => ({ prime: async () => {} }) });
    await page.reply(0, { id: 'synthetic', role, status: 'ready', attempt: 1, binding: randomUUID(), presence: { host: true, guest: true },
      playback: { ...playback, ...(role === 'guest' && { permissionPublication: id }) } });
    if (role === 'host') assert.match(page.view.feedback, /等待搭档允许播放/);
    else {
      assert.equal(page.view.actions.allow, 'enabled');
      page.act('allow');
      assert.equal(JSON.parse(page.requests[1].options.body).publication, id);
    }
    page.dispose();
  }
});

test('suspending an opening page holds participation and returning issues a newer visibility report', async () => {
  const page = roomPage();
  const room = { id: 'synthetic', role: 'guest', status: 'ready', attempt: 1, binding: randomUUID(),
    presence: { host: true, guest: true }, playback: { phase: 'preparing', revision: randomUUID(),
      seats: { host: 'confirmed', guest: 'confirmed' } } };
  await page.reply(0, room);
  page.pageEvent('pagehide');
  assert.equal(page.requests[1]?.options.keepalive, true);
  const hidden = JSON.parse(page.requests[1].options.body);
  assert.equal(hidden.action, 'hidden');
  page.pageEvent('pageshow');
  const visible = JSON.parse(page.requests[2].options.body);
  assert.equal(visible.action, 'visible');
  assert.ok(visible.sequence > hidden.sequence);
  page.dispose();
});
