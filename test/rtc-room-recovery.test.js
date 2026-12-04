import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';
import { createRtcRoomOpening } from '../src/rtc-room-opening.js';

const start = { frame: 0, sample: 0 };
const seekTarget = { pts: 1_000_000, sample: 48_000 };
const admitted = () => true;

function fixture(t) {
  let room = { id: 'synthetic-room', attempt: 1, status: 'ready', duration: 15, mediaPublic: true };
  let source = 'original-import';
  let retirementGate;
  const pages = { host: 'host-page', visitor: 'visitor-page' };
  const preparations = [];
  const releases = [];
  const controls = [];
  const retirements = [];
  let losePublisher;
  let nextReceiver = 0;
  const adapter = {
    successor: () => adapter,
    prepare(scope, _signal, { target, onLoss }) {
      losePublisher = onLoss;
      preparations.push({ scope, target });
      let spent = false, closed = false, playing = true, pts = target?.pts ?? 0;
      return {
        prepared: Promise.resolve(),
        ownedSnapshotMatches: () => true,
        supportsPlaybackControl: () => true,
        control(op, target, canControl) {
          assert(canControl());
          controls.push({ op, target, scope });
          if (op === 'pause') playing = false;
          if (op === 'resume') playing = true;
          if (op === 'seek') pts = target.pts;
          return { event: 'controlled', pts, playing };
        },
        bind: role => {
          const receiverId = String(++nextReceiver);
          return { scope, receiverId, proof: role + receiverId, rtc: { publisher: scope.generation } };
        },
        verify: (_role, binding, proof) => binding.proof === proof,
        release(grant) {
          assert(grant.isCurrent());
          releases.push(grant.origin);
          spent = true;
          return { scope, ...grant.origin };
        },
        async retire(exact) {
          assert.equal(exact, scope);
          retirements.push(exact);
          closed = retirementGate ? await retirementGate.promise : true;
          return closed;
        },
        resourcesClosed: () => closed,
        snapshot: () => ({ spent, cleanup: closed ? 'exact-retire' : 'unconfirmed' }),
      };
    },
  };
  const opening = createRtcRoomOpening({
    room, currentRoom: () => room, currentSource: () => source, published: true,
    adapter, clock: () => 0,
    host: { identity: 'host', playerId: pages.host, isAdmitted: admitted },
  });
  t.after(() => {
    retirementGate?.resolve(true);
    return opening.retire();
  });

  function send(role, action, changes = {}) {
    return opening.update({ role, playerId: pages[role], action, ...changes }, role, admitted);
  }
  async function control(action, { scope, version }, changes = {}) {
    const result = await send('host', action, { scope, version, ...changes });
    assert.equal(result.conflict, false);
    return result.state;
  }
  const ready = (role, { scope, binding }) => send(role, 'ready', { scope, proof: binding.proof, position: 0 });
  async function bindBoth() {
    send('host', 'observe');
    await flush();
    return ['host', 'visitor'].map(role => {
      const { state } = send(role, 'observe');
      assert.ok(state.binding);
      return state;
    });
  }
  async function release([host, visitor]) {
    const before = releases.length;
    assert.equal(ready('host', host).conflict, false);
    assert.equal(ready('host', host).conflict, true);
    await flush();
    assert.equal(releases.length, before);
    assert.equal(ready('visitor', visitor).conflict, false);
    await flush();
    const { state } = send('host', 'observe');
    assert.equal(state.phase, 'released');
    assert.equal(releases.length, before + 1);
    return state;
  }
  async function playAtSeek({ refreshWhilePaused = false } = {}) {
    const initial = await release(await bindBoth());
    await control('pause', initial);
    await flush();
    const selected = await control('seek', send('host', 'observe').state, { position: 1 });
    assert.deepEqual(selected.target, seekTarget);
    if (refreshWhilePaused) {
      const { state } = refresh(initial.scope);
      assert.equal(state.wantsPlay, false);
      assert.deepEqual(state.target, seekTarget);
      send('host', 'observe');
      assert.deepEqual(releases, [start]);
    }
    await control('play', send('host', 'observe').state);
    return send('host', 'observe').state;
  }
  function refresh(scope, role = 'visitor') {
    const previousPlayerId = pages[role];
    pages[role] = previousPlayerId + '-replacement';
    const result = send(role, 'recover', { scope, previousPlayerId });
    assert.equal(result.conflict, false);
    assert.equal(result.state.recovered, true);
    return result;
  }
  return {
    send, control, ready, bindBoth, release, playAtSeek, refresh, preparations, releases, retirements, controls,
    lose({ scope, binding }, role = 'visitor') {
      return send(role, 'unavailable', { scope, receiverId: binding.receiverId, reason: 'connection' });
    },
    failPublisher() { losePublisher(); },
    holdRetirement() {
      retirementGate = Promise.withResolvers();
      return retirementGate.resolve;
    },
    replaceSource() { source = 'new-import'; },
    replaceAttempt() { room = { ...room, attempt: room.attempt + 1 }; },
  };
}

for (const role of ['host', 'visitor']) {
  test(`active ${role} refresh keeps the publisher, peer binding and host authority`, async t => {
    const f = fixture(t);
    const active = await f.playAtSeek();
    const peer = role === 'host' ? 'visitor' : 'host';
    const before = f.send(role, 'observe').state;
    const other = f.send(peer, 'observe').state;
    const control = f.send('host', 'observe').state;
    const reloaded = f.refresh(active.scope, role).state;
    assert.equal(reloaded.phase, 'released');
    assert.equal(reloaded.version, control.version);
    assert.deepEqual(reloaded.target, seekTarget);
    const joined = f.send(role, 'observe').state;
    assert.equal(joined.binding.rtc.publisher, before.binding.rtc.publisher);
    assert.notEqual(joined.binding.receiverId, before.binding.receiverId);
    assert.deepEqual(f.send(peer, 'observe').state.binding, other.binding);
    assert.equal(f.send(role, 'recover', { playerId: role + '-page', scope: active.scope,
      previousPlayerId: role + '-page-replacement' }).conflict, true);
    assert.equal(f.send(role, 'unavailable', { playerId: role + '-page', scope: active.scope,
      receiverId: before.binding.receiverId, reason: 'connection' }).conflict, true);
    assert.equal(f.ready(role, before).conflict, true);
    assert.equal(f.ready(role, joined).conflict, true);
    assert.equal(f.preparations.length, 1);
    assert.equal(f.retirements.length, 0);
    const currentHost = f.send('host', 'observe').state;
    assert.equal(currentHost.canStop, true);
    if (role === 'host') assert.equal(f.send('host', 'pause', { playerId: 'host-page',
      scope: currentHost.scope, version: currentHost.version }).conflict, true);
    if (role === 'visitor') await f.control('pause', control);
    else await f.control('pause', currentHost);
    await flush();
    const paused = f.send('host', 'observe').state;
    assert.equal(paused.wantsPlay, false);
    assert.equal(f.send('host', 'play', { scope: currentHost.scope, version: currentHost.version }).conflict, true);
    const seek = await f.control('seek', paused, { position: 2 });
    assert.equal(seek.wantsPlay, false);
    f.refresh(active.scope, 'host');
    const refreshedPaused = f.send('host', 'observe').state;
    assert.equal(refreshedPaused.wantsPlay, false);
    assert.equal(refreshedPaused.canPlay, true);
    assert.deepEqual((await f.control('play', refreshedPaused)).target, { pts: 2_000_000, sample: 96_000 });
    assert(f.controls.every(item => item.scope === active.scope));
    assert.deepEqual(f.controls.map(({ op }) => op), ['pause', 'seek', 'resume', 'pause', 'seek', 'resume']);
    assert.deepEqual(f.releases, [start]);
    assert.equal(f.retirements.length, 0);
  });

  test(`active ${role} connection loss replaces only its receiver`, async t => {
    const f = fixture(t);
    await f.release(await f.bindBoth());
    const peer = role === 'host' ? 'visitor' : 'host';
    const before = f.send(role, 'observe').state;
    const other = f.send(peer, 'observe').state;
    assert.equal(f.lose(before, role).conflict, false);
    const joined = f.send(role, 'observe').state;
    assert.notEqual(joined.binding.receiverId, before.binding.receiverId);
    assert.equal(joined.binding.rtc.publisher, before.binding.rtc.publisher);
    assert.equal(f.lose(before, role).conflict, true);
    assert.deepEqual(f.send(role, 'observe').state.binding, joined.binding);
    assert.deepEqual(f.send(peer, 'observe').state.binding, other.binding);
    assert.deepEqual(f.releases, [start]);
    assert.equal(f.preparations.length, 1);
    assert.equal(f.retirements.length, 0);
  });
}

test('a playing seek keeps playing on the same released publisher', async t => {
  const f = fixture(t);
  const active = await f.release(await f.bindBoth());
  const sought = await f.control('seek', active, { position: 1 });
  assert.deepEqual(sought.scope, active.scope);
  assert.deepEqual(sought.target, seekTarget);
  assert.equal(sought.wantsPlay, true);
  assert.equal(sought.canSeek, false);
  assert.deepEqual(f.releases, [start]);
  assert.equal(f.retirements.length, 0);
});

test('genuine publisher failure retries the validated first-opening origin after exact retirement', async t => {
  const f = fixture(t);
  const active = await f.release(await f.bindBoth());
  assert.deepEqual(active.target, start);
  f.failPublisher();
  await flush();
  assert.deepEqual((await f.release(await f.bindBoth())).target, start);
  assert.deepEqual(f.releases, [start, start]);
  assert.deepEqual(f.preparations.map(({ target }) => target), [undefined, undefined]);
});

test('host Pause during retirement suspends automatic Recovery at the selected target', async t => {
  const f = fixture(t);
  const active = await f.playAtSeek({ refreshWhilePaused: true });
  const finishRetirement = f.holdRetirement();
  f.failPublisher();
  await flush();
  assert.equal(f.send('host', 'observe').state.phase, 'unconfirmed');
  assert.equal((await f.control('pause', active)).wantsPlay, false);
  finishRetirement(true);
  await flush();
  const { state } = f.send('host', 'observe');
  assert.equal(state.wantsPlay, false);
  assert.equal(state.binding, undefined);
  assert.deepEqual(state.target, seekTarget);
  assert.equal(f.preparations.length, 1);
  await f.control('play', state);
  await f.release(await f.bindBoth());
  assert.deepEqual(f.releases, [start, seekTarget]);
});

for (const fence of ['unconfirmed retirement', 'source replacement', 'attempt replacement']) {
  test(`Recovery respects ${fence}`, async t => {
    const f = fixture(t);
    await f.playAtSeek();
    const targeted = await f.bindBoth();
    const active = f.send('host', 'observe').state;
    const finishRetirement = f.holdRetirement();
    f.failPublisher();
    if (fence === 'source replacement') f.replaceSource();
    if (fence === 'attempt replacement') f.replaceAttempt();
    finishRetirement(fence !== 'unconfirmed retirement');
    await flush();
    const { state } = f.send('host', 'observe');
    assert.equal(state.binding, undefined);
    assert.equal(f.ready('visitor', targeted[1]).conflict, true);
    assert.equal(f.preparations.length, 1);
    assert.deepEqual(f.releases, [start]);
    if (fence === 'unconfirmed retirement') {
      assert.equal(state.phase, 'unconfirmed');
      assert.deepEqual(state.target, seekTarget);
    } else {
      assert.equal(state.wantsPlay, false);
      assert.equal(state.target, null);
    }
    if (fence === 'attempt replacement') {
      assert.equal(state.scope.attempt, active.scope.attempt + 1);
      assert.equal(state.canPlay, true);
      await f.control('play', state);
      assert.deepEqual((await f.release(await f.bindBoth())).target, start);
    }
  });
}
