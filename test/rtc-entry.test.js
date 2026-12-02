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
