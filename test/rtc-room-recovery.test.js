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
  const adapter = {
    successor: () => adapter,
    prepare(scope, _signal, { target }) {
      preparations.push({ scope, target });
      let spent = false, closed = false;
      return {
        prepared: Promise.resolve(),
        ownedSnapshotMatches: () => true,
        bind: role => ({ scope, proof: role + scope.generation }),
        verify: (_role, binding, proof) => binding.proof === proof,
        release(grant) {
          assert(grant.isCurrent());
          releases.push(grant.origin);
          spent = true;
          return { scope, ...grant.origin };
        },
        async retire(exact) {
          assert.equal(exact, scope);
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
  function control(action, { scope, version }, changes = {}) {
    const result = send('host', action, { scope, version, ...changes });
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
    control('pause', initial);
    await flush();
    const selected = control('seek', send('host', 'observe').state, { position: 1 });
    assert.deepEqual(selected.target, seekTarget);
    if (refreshWhilePaused) {
      const { state } = refresh(initial.scope);
      assert.equal(state.wantsPlay, false);
      assert.deepEqual(state.target, seekTarget);
      send('host', 'observe');
      assert.deepEqual(releases, [start]);
    }
    control('play', send('host', 'observe').state);
    return await bindBoth();
  }
  function refresh(scope) {
    const previousPlayerId = pages.visitor;
    pages.visitor = 'replacement-page';
    const result = send('visitor', 'recover', { scope, previousPlayerId });
    assert.equal(result.conflict, false);
    assert.equal(result.state.recovered, true);
    return result;
  }
  return {
    send, control, ready, bindBoth, release, playAtSeek, refresh, preparations, releases,
    lose(scope) {
      return send('visitor', 'unavailable', { scope, reason: 'connection' });
    },
    holdRetirement() {
      retirementGate = Promise.withResolvers();
      return retirementGate.resolve;
    },
    replaceSource() { source = 'new-import'; },
    replaceAttempt() { room = { ...room, attempt: room.attempt + 1 }; },
  };
}

for (const interruption of ['refresh', 'connection loss']) {
  test(`active visitor ${interruption} recovers the selected target after exact retirement and fresh Ready`, async t => {
    const f = fixture(t);
    const targeted = await f.playAtSeek();
    const active = await f.release(targeted);
    const finishRetirement = f.holdRetirement();
    if (interruption === 'refresh') f.refresh(active.scope);
    else assert.equal(f.lose(active.scope).conflict, false);
    await flush();
    const { state } = f.send('host', 'observe');
    assert.equal(state.wantsPlay, true);
    assert.deepEqual(state.target, seekTarget);
    assert.equal(state.binding, undefined);
    assert.equal(f.preparations.length, 2);
    assert.equal(f.ready('visitor', targeted[1]).conflict, true);

    finishRetirement(true);
    await flush();
    const successor = await f.bindBoth();
    assert.notDeepEqual(successor[1].scope, active.scope);
    assert.deepEqual(successor[1].target, seekTarget);
    assert.deepEqual(successor[1].ready, { host: false, visitor: false });
    assert.equal(f.ready('visitor', targeted[1]).conflict, true);
    assert.equal(f.ready('visitor', { ...successor[1], binding: targeted[1].binding }).conflict, true);
    assert.equal(f.lose(active.scope).conflict, true);
    if (interruption === 'refresh') {
      assert.equal(f.send('visitor', 'observe', { playerId: 'visitor-page' }).conflict, true);
    }
    assert.deepEqual((await f.release(successor)).target, seekTarget);
    assert.deepEqual(f.releases, [start, seekTarget, seekTarget]);
    assert.equal(f.preparations.length, 3);
    assert.deepEqual(f.preparations[2].target, seekTarget);
  });
}

test('Recovery after first playback reuses the validated first-opening origin', async t => {
  const f = fixture(t);
  const active = await f.release(await f.bindBoth());
  assert.deepEqual(active.target, start);
  f.refresh(active.scope);
  await flush();
  assert.deepEqual((await f.release(await f.bindBoth())).target, start);
  assert.deepEqual(f.releases, [start, start]);
  assert.deepEqual(f.preparations.map(({ target }) => target), [undefined, undefined]);
});

test('host Pause during retirement suspends automatic Recovery at the selected target', async t => {
  const f = fixture(t);
  const active = await f.release(await f.playAtSeek({ refreshWhilePaused: true }));
  const finishRetirement = f.holdRetirement();
  assert.equal(f.lose(active.scope).conflict, false);
  await flush();
  assert.equal(f.send('host', 'observe').state.phase, 'unconfirmed');
  assert.equal(f.control('pause', active).wantsPlay, false);
  finishRetirement(true);
  await flush();
  const { state } = f.send('host', 'observe');
  assert.equal(state.wantsPlay, false);
  assert.equal(state.binding, undefined);
  assert.deepEqual(state.target, seekTarget);
  assert.equal(f.preparations.length, 2);
  f.control('play', state);
  await f.release(await f.bindBoth());
  assert.deepEqual(f.releases, [start, seekTarget, seekTarget]);
});

for (const fence of ['unconfirmed retirement', 'source replacement', 'attempt replacement']) {
  test(`Recovery respects ${fence}`, async t => {
    const f = fixture(t);
    const targeted = await f.playAtSeek();
    const active = await f.release(targeted);
    const finishRetirement = f.holdRetirement();
    assert.equal(f.lose(active.scope).conflict, false);
    if (fence === 'source replacement') f.replaceSource();
    if (fence === 'attempt replacement') f.replaceAttempt();
    finishRetirement(fence !== 'unconfirmed retirement');
    await flush();
    const { state } = f.send('host', 'observe');
    assert.equal(state.binding, undefined);
    assert.equal(f.ready('visitor', targeted[1]).conflict, true);
    assert.equal(f.preparations.length, 2);
    assert.deepEqual(f.releases, [start, seekTarget]);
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
      f.control('play', state);
      assert.deepEqual((await f.release(await f.bindBoth())).target, start);
    }
  });
}
