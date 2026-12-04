import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startServer } from '../src/server.js';

test('the composed RTC server advertises RTC from the normal room entry', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rtc-room-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const password = 'synthetic-entry-password';
  const rtc = { clockNow: () => performance.now(), acquirePublisher() { assert.fail('no owner before approval'); } };
  const app = await startServer({ password, dataDir, port: 0, rtc, importVideo: async () => 15 });
  t.after(() => app.close());
  const post = (path, body, cookie) => fetch(app.localOrigin + path, {
    method: 'POST', headers: { Origin: app.origin, 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: JSON.stringify(body),
  });
  const login = await post('/api/session', { password });
  assert.equal(login.status, 204);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const response = await post('/api/rooms', { url: 'https://www.bilibili.com/video/BV1TDyazeEuY' }, cookie);
  assert.equal(response.status, 201);
  const room = await response.json();
  assert.equal(room.delivery, 'rtc');
  assert.equal(room.mediaUrl, null);
});

test('authenticated RTC room polls keep the admitted seats present even without Ready', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rtc-presence-test-'));
  const password = 'synthetic-presence-password';
  let now = 1_800_000_000_000;
  const app = await startServer({ password, dataDir, port: 0, now: () => now, importVideo: async () => 15,
    rtc: { clockNow: () => now, acquirePublisher() { assert.fail('No publisher without a playback request'); } } });
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  function send(path, body, cookie) {
    return fetch(app.localOrigin + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { ...(body !== undefined && { Origin: app.origin, 'Content-Type': 'application/json' }),
        ...(cookie && { Cookie: cookie }) }, body: JSON.stringify(body) });
  }
  const cookieOf = response => response.headers.get('set-cookie').split(';')[0];
  const host = cookieOf(await send('/api/session', { password }));
  const room = await (await send('/api/rooms', { url: 'https://www.bilibili.com/video/BV1TDyazeEuY' }, host)).json();
  const path = '/api/rooms/' + room.id;
  const joined = await send(path + '/join', { token: room.invitation.token });
  const visitor = cookieOf(joined), { requestId } = await joined.json();
  assert.equal((await send(path + '/approve', { requestId, startPlayback: true, playerId: room.id }, host)).status, 200);

  const leaseAndIdle = 65_000;
  now += leaseAndIdle - 1;
  assert.equal((await (await send(path + '/join', undefined, visitor)).json()).state, 'approved');
  now += 1; // Passing the old deadline must not end the room.
  const stillOpen = await (await send(path + '/join', undefined, visitor)).json();
  assert.equal(stillOpen.state, 'approved');
  now += leaseAndIdle - 1;
  assert.equal((await send(path)).status, 401);
  assert.notEqual((await (await send(path + '/join')).json()).state, 'approved');
  now += 1; // A return at the new deadline is too late.
  assert.deepEqual(await (await send(path, undefined, host)).json(), { status: 'ended' });
  assert.equal((await (await send(path + '/join', undefined, visitor)).json()).state, 'ended');
});
