import { trialStore } from './trial-store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { startServer } from '../../src/server.js';
import { createHostTrial } from './exchange.js';

async function fixture(t, signSource) {
  const dataDir = await mkdtemp(join(tmpdir(), 'trial-source-'));
  const grant = { app: 'trial', uid: 20, channel: 'one' };
  const publisher = createHostTrial({ grant, audience: [], expiresAt: Date.now()+300000, signSource });
  const upload = Promise.withResolvers(), verify = Promise.withResolvers();
  const privateStore = {
    identity: 'https://s3.example.test/isolated',
    async put(key, path) { upload.resolve({ key, body: await readFile(path) }); return true; },
    async get() { return Readable.from([await verify.promise]); },
  };
  const app = await startServer({ dataDir, port: 0, rtcMedia: {}, privateStore,
    importVideo: async ({ output }) => { await writeFile(output, 'fixture'); return 110; },
    hostPoll: publisher.poll,
  });
  t.after(async () => {
    verify.resolve('fixture');
    publisher.browserClosed();
    await app.close();
    await rm(dataDir, { recursive: true });
  });
  const post = (path, token, body) => fetch(app.origin + '/api/rooms' + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { Origin: app.origin, 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
  });
  const room = await (await post('', '', { requestId: randomUUID(), url: 'https://www.bilibili.com/video/BV1TDyazeEuY' })).json();
  const stored = await upload.promise;
  const open = async link => {
    const token = link.split('#')[1];
    const view = await (await post('/' + room.id + '/open', token,
      { tabId: randomUUID(), pageId: randomUUID(), generation: 1, takeover: true })).json();
    const poll = (extra = {}) => post('/' + room.id + '/playback', token, {
      action: 'trial-poll', register: true, lease, binding: view.binding, attempt: view.attempt, ...extra,
    });
    return { poll, view };
  };
  const lease = randomUUID();
  const finish = async () => { verify.resolve(stored.body); await app.cleanSources(); };
  return { host: () => open(room.managementLink), guest: () => open(room.viewingLink), stored, finish };
}

test('only the current host lease can obtain the verified Room object, never a requested key', async t => {
  const signed = [];
  const url = 'https://s3.example.test/isolated/movie.mp4?temporary=test';
  const f = await fixture(t, async key => { signed.push(key); return url; });
  const h = await f.host(), g = await f.guest();
  assert.equal((await g.poll()).status, 403);
  assert.equal((await h.poll({attempt: h.view.attempt + 1})).status, 409);
  assert.equal((await h.poll()).status, 409);
  assert.deepEqual(signed, []);
  await f.finish();
  assert.equal((await h.poll({lease: randomUUID()})).status, 409);
  const result = await h.poll({ key: 'other.mp4' });
  assert.equal(result.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await result.json(), { kind: 'registered', sourceUrl: url });
  assert.equal((await h.poll()).status, 409);
  assert.deepEqual(signed, [f.stored.key]);
  assert.ok(!JSON.stringify((await f.guest()).view).includes('s3.example.test'));
  await f.host();
  assert.equal((await h.poll()).status, 409);
});

test('a replacement host invalidates a signing reply still in flight', async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const f = await fixture(t, async () => { started.resolve(); return finish.promise; });
  await f.finish();
  const h = await f.host();
  const response = h.poll();
  await started.promise;
  await f.host();
  finish.resolve('https://s3.example.test/isolated/movie.mp4?temporary=test');
  assert.equal((await response).status, 409);
});

test('the trial uses an expiring GET for one object and leaves Range selectable', async () => {
  const store = trialStore({
    TRIAL_S3_ENDPOINT: 'https://s3.example.test', TRIAL_S3_BUCKET: 'isolated',
    TRIAL_S3_ACCESS_KEY_ID: 'fixture', TRIAL_S3_SECRET_ACCESS_KEY: 'fixture-secret',
  });
  try {
    const key = 'bwp/private-sources/v1/BV1TDyazeEuY/1/' + randomUUID() + '.mp4';
    const url = new URL(await store.signSource(key));
    assert.equal(url.origin, 'https://s3.example.test');
    assert.equal(url.pathname, '/isolated/' + key);
    assert.equal(url.searchParams.get('X-Amz-Expires'), '240');
    assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'host');
    assert.ok(url.searchParams.has('X-Amz-Signature'));
    assert.ok(!url.href.includes('fixture-secret'));
    await assert.rejects(async () => store.signSource('unrelated.mp4'));
  } finally { store.close(); }
});

test('a different local generation cannot prepare after the private read was issued', async () => {
  const publisher = createHostTrial({
    grant: { uid: 1 }, audience: [], expiresAt: Date.now() + 300000,
    signSource: async () => 'https://s3.example.test/isolated/movie.mp4?temporary=test',
  });
  const roomId = randomUUID(), attempt = 1;
  const registration = await publisher.poll({
    roomId, attempt, binding: randomUUID(), lease: randomUUID(), register: true, current: () => true,
    verifiedBackup: () => ({ key: 'selected', path: 'first.mp4' }),
  });
  assert.equal(registration.kind, 'registered');
  assert.throws(() => publisher.prepare({ roomId, attempt, generation: randomUUID() },
    new AbortController().signal, { source: 'other.mp4' }), /No current trial page/);
  publisher.browserClosed();
});

test('trial source signing never falls back to production storage', () => {
  const env = { PRIVATE_SOURCE_S3_BUCKET: 'production' };
  assert.throws(() => trialStore(env), /Separate trial bucket/);
  assert.throws(() => trialStore({ ...env, TRIAL_S3_BUCKET: 'production' }), /Separate trial bucket/);
});
