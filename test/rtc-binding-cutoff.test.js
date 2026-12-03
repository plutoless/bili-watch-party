import assert from 'node:assert/strict';
import test from 'node:test';
import { createRtcOpening } from '../src/rtc-opening.js';

test('Observe never exposes a binding whose creation reaches the exclusive opening cutoff', async () => {
  let clock = 1_000, retires = 0, publishes = 0;
  const bound = [];
  const room = { id: 'synthetic-room', attempt: 1, status: 'ready', mediaPublic: true };
  const host = { identity: 'host-session', playerId: 'host-page', isAdmitted: () => true };
  const opening = createRtcOpening({ room, epoch: 'synthetic-epoch', version: 0, host,
    clock: () => clock, currentRoom: () => room, currentSource: () => 'exact-import',
    source: '/unused-inert-rtc-source', published: true,
    adapter: {
      prepare() {
        return {
          prepared: Promise.resolve(),
          ownedSnapshotMatches: () => true,
          bind(role) {
            bound.push(role);
            if (role === 'visitor') clock = 6_000;
            return { proof: 'inert-' + role };
          },
          snapshot: () => ({ spent: false, cleanup: retires ? 'exact-retire' : undefined }),
          retire() { retires++; return true; },
          release() { publishes++; },
        };
      },
    },
  });
  const hostView = () => opening.update({ action: 'observe', role: 'host', playerId: host.playerId },
    host.identity, host.isAdmitted).state;
  assert.equal(hostView().binding, undefined);
  await Promise.resolve();
  clock = 5_999;
  const hostBinding = hostView().binding;
  assert(hostBinding);
  assert.equal(hostView().binding, hostBinding);
  const visitorView = () => opening.update({ action: 'observe', role: 'visitor', playerId: 'visitor-page' },
    'visitor-session', () => true).state;
  const crossed = visitorView();
  assert.equal(crossed.binding, undefined);
  assert.equal(crossed.canStop, false);
  assert.deepEqual(crossed.ready, { host: false, visitor: false });
  await opening.retire();
  assert.equal(hostView().binding, undefined);
  assert.equal(visitorView().binding, undefined);
  assert.deepEqual(bound, ['host', 'visitor']);
  assert.equal(retires, 1);
  assert.equal(publishes, 0);
});
