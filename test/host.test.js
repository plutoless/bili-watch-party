import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { createImporter } from '../src/importer.js';
import { createR2Media } from '../src/r2-media.js';
import { startServer } from '../src/server.js';
import { startR2Fixture } from './r2-fixture.js';

const source = 'https://www.bilibili.com/video/BV1TDyazeEuY';
const fixturePassword = 'synthetic-test-password';

test('R2 retries preserve one publication across an ambiguous write and restart', async t => {
  const storage = await startR2Fixture();
  t.after(storage.close);
  let imports = 0;
  let time = Date.now();
  const app = await setup(t, async ({ output }) => {
    imports++;
    await writeFile(output, 'synthetic object');
    return 15;
  }, { r2Media: createR2Media(storage.options), now: () => time });
  let cookie = await app.login();
  storage.nextUpload = 'hold';
  const [code, { id }] = await app.submit(cookie);
  assert.equal(code, 201);
  const roomPath = '/api/rooms/' + id;
  const retry = attempt => app.request(roomPath + '/retry', {
    cookie, method: 'POST', body: { attempt },
  });
  await storage.uploadHeld;
  const uploading = await app.status(cookie, id, 'publishing');
  assert.equal(uploading.mediaUrl, null);
  assert.equal((await app.request('/media/' + id + '.mp4', { cookie })).status, 404);
  storage.releaseUpload();
  assert.equal((await app.status(cookie, id, 'failed')).error.code, 'publication');
  assert.equal(storage.objects.size, 0);

  storage.publicReadable = false;
  storage.nextUpload = 'dropResponse';
  await Promise.all([retry(1), retry(1)]);
  assert.equal((await app.status(cookie, id, 'failed')).attempt, 2);
  assert.equal(storage.objects.size, 1);
  await app.restart();
  cookie = await app.login();
  // A previous PUT can commit just after the retry observes an absent object.
  storage.nextHeadMissing = true;
  await retry(2);
  const unreadable = await app.status(cookie, id, 'failed');
  assert.equal(unreadable.attempt, 3);
  assert.equal(unreadable.mediaUrl, null);
  assert.equal(storage.writes, 1);
  assert.equal(storage.conflicts, 1);

  storage.publicReadable = true;
  await retry(3);
  const ready = await app.status(cookie, id, 'ready');
  assert.equal(await (await fetch(ready.mediaUrl)).text(), 'synthetic object');
  assert.equal(storage.writes, 1);
  assert.equal(imports, 1);
  assert.equal((await app.request('/media/' + id + '.mp4', { cookie })).status, 404);
  assert.equal((await app.request(roomPath)).status, 401);

  storage.headUnavailable = true;
  time += 60_000;
  assert.equal((await app.request(roomPath, { cookie }).then(r => r.json())).status, 'ready');
  storage.headUnavailable = false;
  storage.remove(ready.mediaUrl);
  time += 60_000;
  const expired = await app.status(cookie, id, 'media-expired');
  assert.equal(expired.mediaUrl, null);
  assert.equal((await fetch(ready.mediaUrl)).status, 404);
  await Promise.all([retry(expired.attempt), retry(expired.attempt)]);
  const reimported = await app.status(cookie, id, 'ready');
  assert.notEqual(reimported.mediaUrl, ready.mediaUrl);
  assert.equal((await fetch(ready.mediaUrl)).status, 404);
  assert.equal(storage.objects.size, 1);
  assert.equal(storage.writes, 2);
  assert.equal(imports, 2);

  const application = await app.request(roomPath + '/join', {
    method: 'POST', body: { token: reimported.invitation.token },
  });
  const { requestId } = await application.json();
  const visitor = application.headers.get('set-cookie').split(';')[0];
  assert.equal((await app.request(roomPath + '/approve', { cookie, method: 'POST', body: { requestId } })).status, 200);
  storage.remove(reimported.mediaUrl);
  time += 60_000;
  await app.status(cookie, id, 'media-expired');
  const end = cookie => app.request(roomPath + '/end', { cookie, method: 'POST', body: {} });
  assert.equal((await end()).status, 401);
  assert.equal((await end(visitor)).status, 401);
  const ended = await end(cookie);
  assert.equal(ended.status, 200);
  assert.equal((await ended.json()).status, 'ended');
});

async function setup(t, importVideo, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'watch-party-test-'));
  let app;
  t.after(async () => {
    await app?.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  async function start() {
    app = await startServer({ dataDir, password: fixturePassword, port: 0, importVideo, ...options });
  }
  await start();
  function request(path, { cookie, method = 'GET', body, headers } = {}) {
    return fetch(app.localOrigin + path, {
      method,
      headers: {
        ...(cookie && { Cookie: cookie }),
        ...(method === 'POST' && { Origin: app.origin, 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }
  async function login() {
    const response = await request('/api/session', {
      method: 'POST', body: { password: fixturePassword },
    });
    assert.equal(response.status, 204);
    return response.headers.get('set-cookie').split(';')[0];
  }
  async function submit(cookie, url = source) {
    const response = await request('/api/rooms', { cookie, method: 'POST', body: { url } });
    return [response.status, await response.json()];
  }
  async function status(cookie, id, expected) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await request('/api/rooms/' + id, { cookie });
      assert.equal(response.status, 200);
      const room = await response.json();
      if (room.status === expected) return room;
      await setTimeout(20);
    }
    assert.fail('Room did not reach ' + expected);
  }
  return {
    request, login, submit, status,
    dataDir,
    async restart() {
      await app.close();
      app = null;
      await start();
    },
  };
}

test('anonymous requests cannot create, inspect, retry, or read media from a room', async t => {
  const app = await setup(t, async () => assert.fail('Anonymous submission started an import'));
  assert.equal((await app.submit())[0], 401);
  const cookie = await app.login();
  const id = '00000000-0000-4000-8000-000000000000';
  const url = '/api/rooms/' + id;
  assert.equal((await app.request(url)).status, 401);
  assert.equal((await app.request(url + '/retry', { method: 'POST' })).status, 401);
  assert.equal((await app.request('/media/' + id + '.mp4', {
    method: 'HEAD', headers: { Range: 'bytes=0-0' },
  })).status, 401);
  assert.equal((await app.request('/api/rooms', {
    cookie, method: 'POST', body: { url: source }, headers: { Origin: 'https://example.org' },
  })).status, 403);
});

test('split HTTPS mode limits credentialed API and media access to the configured web origin', async t => {
  const publicOrigin = 'https://api-watch.example.org';
  const webOrigin = 'https://watch.example.org';
  const app = await setup(t, async () => assert.fail('Unexpected import'), { publicOrigin, webOrigin });
  const otherOrigin = 'https://other.example.org';
  const session = '/api/session';
  const preflight = origin => app.request(session, {
    method: 'OPTIONS',
    headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
  });
  const allowed = await preflight(webOrigin);
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), webOrigin);
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');
  assert.match(allowed.headers.get('access-control-allow-methods'), /POST/);
  assert.match(allowed.headers.get('access-control-allow-headers'), /Content-Type/);
  const denied = await preflight(otherOrigin);
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
  assert.equal(denied.headers.get('vary'), 'Origin');

  const loginOptions = { method: 'POST', body: { password: fixturePassword } };
  assert.equal((await app.request(session, loginOptions)).status, 403);
  const login = await app.request(session, { ...loginOptions, headers: { Origin: webOrigin } });
  assert.equal(login.status, 204);
  const setCookie = login.headers.get('set-cookie');
  assert.match(setCookie, /; HttpOnly; SameSite=Strict; Secure;/);
  assert.doesNotMatch(setCookie, /; Domain=/i);
  const cookie = setCookie.split(';')[0];
  for (const [origin, status] of [[webOrigin, 204], [otherOrigin, 403], ['null', 403]]) {
    const response = await app.request(session, { cookie, headers: { Origin: origin } });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('access-control-allow-origin'), status === 204 ? webOrigin : null);
  }
  const media = '/media/00000000-0000-4000-8000-000000000000.mp4';
  const response = await app.request(media, {
    method: 'HEAD', headers: { Origin: webOrigin, Range: 'bytes=0-0' },
  });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('access-control-allow-origin'), webOrigin);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
});

test('supported links normalize to one room per part; unsupported links fail before import', async t => {
  const jobs = [];
  const app = await setup(t, async ({ source, output }) => {
    jobs.push(source);
    await writeFile(output, 'synthetic bytes for the HTTP range protocol test');
    return 5;
  });
  const cookie = await app.login();
  for (const invalid of [
    'https://www.bilibili.com.example.org/video/BV1TDyazeEuY',
    'https://user@www.bilibili.com/video/BV1TDyazeEuY',
    'https://www.bilibili.com/video/BV1TDyazeEuY?p=0',
    'https://www.bilibili.com/video/BV1TDyazeEuY?p=1&p=2',
    'https://www.bilibili.com/bangumi/play/ep1',
  ]) {
    const [status, body] = await app.submit(cookie, invalid);
    assert.equal(status, 400);
    assert.equal(body.error.code, 'invalid');
  }
  const submissions = await Promise.all([
    app.submit(cookie),
    app.submit(cookie, 'http://m.bilibili.com/video/BV1TDyazeEuY/?p=01&share_source=copy_web'),
    app.submit(cookie, source + '?p=1#t=12'),
  ]);
  assert.deepEqual(submissions.map(([status]) => status).sort(), [200, 200, 201]);
  const id = submissions[0][1].id;
  const firstInvitation = submissions.find(([status]) => status === 201)[1].invitation;
  assert.ok(/^[a-f0-9]{64}$/.test(firstInvitation.token));
  assert.ok(firstInvitation.expiresAt > Date.now());
  for (const [, room] of submissions) {
    assert.equal(room.id, id);
    assert.ok(room.invitation?.token === firstInvitation.token, 'Deduplication must keep the original invitation');
    assert.equal(room.invitation.expiresAt, firstInvitation.expiresAt);
  }
  assert.equal((await app.status(cookie, id, 'ready')).part, 1);
  assert.deepEqual(jobs, [{ bvid: 'BV1TDyazeEuY', part: 1 }]);

  const [status, otherPart] = await app.submit(cookie, source + '?p=2');
  assert.equal(status, 201);
  assert.notEqual(otherPart.id, id);
  assert.equal((await app.status(cookie, otherPart.id, 'ready')).part, 2);
});

test('a transient first failure can be retried once in the same room and publishes media only when ready', async t => {
  let attempts = 0;
  const downloading = Promise.withResolvers();
  const preparing = Promise.withResolvers();
  const offline = createImporter({ fetch: async () => { throw new TypeError('Synthetic connection reset'); } });
  const fixture = 'ABCDEF0123456789';
  const app = await setup(t, async job => {
    if (++attempts === 1) return offline(job);
    job.update({ title: '验收影片', partTitle: '第一部分' });
    await Promise.race([downloading.promise, setTimeout(2000, undefined, { signal: job.signal })]);
    job.update({ status: 'preparing' });
    await Promise.race([preparing.promise, setTimeout(2000, undefined, { signal: job.signal })]);
    await writeFile(job.output, fixture);
    return 10;
  });
  const cookie = await app.login();
  const [, submitted] = await app.submit(cookie);
  assert.equal(submitted.status, 'queued');
  const failed = await app.status(cookie, submitted.id, 'failed');
  assert.equal(failed.error.code, 'network');
  assert.equal(failed.error.retryable, true);
  assert.match(failed.error.message, /重试/);
  assert.equal(failed.mediaUrl, null);
  const [, duplicate] = await app.submit(cookie);
  assert.equal(duplicate.id, submitted.id);
  assert.equal(duplicate.status, 'failed');
  const roomUrl = '/api/rooms/' + submitted.id;
  const mediaUrl = '/media/' + submitted.id + '.mp4';
  const application = await app.request(roomUrl + '/join', {
    method: 'POST', body: { token: submitted.invitation.token },
  });
  const { state, requestId } = await application.json();
  assert.equal(state, 'pending');
  const retries = await Promise.all(Array.from({ length: 3 }, () =>
    app.request(roomUrl + '/retry', { cookie, method: 'POST', body: { attempt: failed.attempt } })));
  for (const response of retries) {
    const room = await response.json();
    assert.equal(room.id, submitted.id);
    assert.ok(room.invitation?.token === submitted.invitation.token, 'Retry must keep the original invitation');
    assert.equal(room.invitation.expiresAt, submitted.invitation.expiresAt);
    assert.ok(room.requests.length === 1 && room.requests[0].id === requestId, 'Retry must keep the pending request');
  }
  const pending = await app.status(cookie, submitted.id, 'downloading');
  assert.equal(pending.title, '验收影片');
  assert.equal(pending.partTitle, '第一部分');
  assert.equal((await app.request(mediaUrl, { cookie })).status, 404);
  downloading.resolve();
  await app.status(cookie, submitted.id, 'preparing');
  preparing.resolve();
  const ready = await app.status(cookie, submitted.id, 'ready');
  assert.equal(ready.mediaUrl, mediaUrl);
  assert.equal(ready.error, null);
  assert.equal(attempts, 2);

  for (const [range, start, end] of [
    ['bytes=0-1', 0, 1], ['bytes=13-', 13, 15], ['bytes=-4', 12, 15], ['bytes=15-50', 15, 15],
  ]) {
    const response = await app.request(mediaUrl, { cookie, headers: { Range: range } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), 'bytes ' + start + '-' + end + '/16');
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(await response.text(), fixture.slice(start, end + 1));
  }
  const head = await app.request(mediaUrl, { cookie, method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '16');
  const unsatisfiable = await app.request(mediaUrl, { cookie, headers: { Range: 'bytes=16-' } });
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers.get('content-range'), 'bytes */16');
  assert.equal((await app.request(mediaUrl)).status, 401);
  const forgedCookie = cookie.slice(0, -1) + (cookie.endsWith('a') ? 'b' : 'a');
  assert.equal((await app.request(mediaUrl, { cookie: forgedCookie })).status, 401);
});

test('replaying an old retry after a fast failure does not start another attempt', async t => {
  let attempts = 0;
  const importer = createImporter({ fetch: async () => {
    attempts++;
    return new Response(null, { status: 503 });
  } });
  const app = await setup(t, importer);
  const cookie = await app.login();
  const [, room] = await app.submit(cookie);
  const failed = await app.status(cookie, room.id, 'failed');
  const path = '/api/rooms/' + room.id + '/retry';
  const repeat = { cookie, method: 'POST', body: { attempt: failed.attempt } };
  assert.equal((await app.request(path, repeat)).status, 200);
  const nextFailure = await app.status(cookie, room.id, 'failed');
  assert.equal(nextFailure.attempt, failed.attempt + 1);
  const replay = await app.request(path, repeat);
  assert.equal((await replay.json()).status, 'failed');
  assert.equal(attempts, 2);
});

test('public access, missing part, and unsupported format have distinct actionable statuses', async t => {
  const options = [
    ['access', 1, () => ({ code: -403 })],
    ['part', 2, () => ({ code: 0, data: { title: '验收影片', pages: [{ page: 1, cid: 123 }] } })],
    ['format', 1, url => ({ code: 0, data: url.pathname.endsWith('/view')
      ? { title: '验收影片', pages: [{ page: 1, cid: 123, duration: 818 }] }
      : { dash: { video: [{ id: 32, codecs: 'hvc1.1.6.L120.90' }] } },
    })],
    ['access', 1, url => ({ code: 0, data: url.pathname.endsWith('/view')
      ? { title: '验收影片', pages: [{ page: 1, cid: 123, duration: 818 }] }
      : { is_preview: 1, timelength: 60_000 },
    })],
  ];
  for (const [index, [code, part, respond]] of options.entries()) {
    await t.test(code + ' ' + (index + 1), async t => {
      const app = await setup(t, createImporter({ fetch: async url => Response.json(respond(url)) }));
      const cookie = await app.login();
      const [, room] = await app.submit(cookie, source + '?p=' + part);
      const failed = await app.status(cookie, room.id, 'failed');
      assert.equal(failed.error.code, code);
      assert.ok(failed.error.message);
      assert.equal(failed.mediaUrl, null);
    });
  }
});

test('media download tries backup URLs and distinguishes a refusal from a transient error', async t => {
  for (const [backupStatus, expected] of [[404, 'access'], [503, 'network']]) {
    await t.test(expected, async t => {
      const attempted = [];
      const importer = createImporter({ fetch: async url => {
        if (url.pathname.endsWith('/view')) {
          return Response.json({ code: 0, data: {
            title: '验收影片', pages: [{ page: 1, cid: 123, duration: 818 }],
          } });
        }
        if (url.pathname.endsWith('/playurl')) {
          return Response.json({ code: 0, data: { dash: {
            video: [{
              id: 32, codecs: 'avc1.64001f',
              baseUrl: 'https://cdn.bilivideo.com/primary',
              backupUrl: ['https://cdn.bilivideo.com/backup'],
            }],
            audio: [{ codecs: 'mp4a.40.2' }],
          } } });
        }
        attempted.push(url.pathname);
        return new Response(null, { status: url.pathname === '/primary' ? 403 : backupStatus });
      } });
      const app = await setup(t, importer);
      const cookie = await app.login();
      const [, room] = await app.submit(cookie);
      const failed = await app.status(cookie, room.id, 'failed');
      assert.deepEqual(attempted, ['/primary', '/backup']);
      assert.equal(failed.error.code, expected);
      assert.equal(failed.mediaUrl, null);
    });
  }
});

test('media import requests full byte ranges and skips incomplete tracks', async t => {
  const workDir = await mkdtemp(join(tmpdir(), 'watch-media-range-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const attempted = [];
  const response = (body, range) => new Response(body, {
    status: 206, headers: { 'Content-Range': range },
  });
  const importer = createImporter({ ffmpeg: 'false', fetch: async (url, options) => {
    if (url.pathname.endsWith('/view')) {
      return Response.json({ code: 0, data: {
        title: '验收影片', pages: [{ page: 1, cid: 123, duration: 4 }],
      } });
    }
    if (url.pathname.endsWith('/playurl')) {
      return Response.json({ code: 0, data: { dash: {
        video: [{
          id: 32, codecs: 'avc1.64001f',
          baseUrl: 'https://cdn.bilivideo.com/partial',
          backupUrl: [
            'https://other.akamaized.net/unrelated',
            'https://upos-hz-mirrorakam.akamaized.net/truncated',
            'https://cdn.bilivideo.com/video',
          ],
        }],
        audio: [{ codecs: 'mp4a.40.2', baseUrl: 'https://upos-hz-mirrorakam.akamaized.net/audio' }],
      } } });
    }
    attempted.push(url.pathname);
    if (options.headers.Range !== 'bytes=0-') return new Response(null, { status: 567 });
    if (url.pathname === '/partial') return response('ab', 'bytes 0-1/4');
    if (url.pathname === '/truncated') return response('abc', 'bytes 0-3/4');
    if (url.pathname === '/video') return response('abcd', 'bytes 0-3/4');
    if (url.pathname === '/audio') return response('xyz', 'bytes 0-2/3');
    assert.fail('Untrusted CDN requested');
  } });
  // Stop at FFmpeg so the fixture can assert exactly which bytes reached it.
  await assert.rejects(importer({
    source: { bvid: 'BV1TDyazeEuY', part: 1 }, workDir, output: join(workDir, 'ready.mp4'),
    update() {}, signal: new AbortController().signal,
  }), { code: 'processing' });
  assert.deepEqual(attempted, ['/partial', '/truncated', '/video', '/audio']);
  assert.equal(await readFile(join(workDir, 'video.m4s'), 'utf8'), 'abcd');
  assert.equal(await readFile(join(workDir, 'audio.m4s'), 'utf8'), 'xyz');
});

test('only the explicitly approved visitor can watch, including during competing approvals', async t => {
  const download = Promise.withResolvers();
  const app = await setup(t, async ({ output, signal }) => {
    await Promise.race([download.promise, setTimeout(2000, undefined, { signal })]);
    await writeFile(output, 'abcd');
    return 5;
  });
  const host = await app.login();
  const [, room] = await app.submit(host);
  const path = '/api/rooms/' + room.id;
  const media = '/media/' + room.id + '.mp4';
  const post = (action, body = {}, cookie = host) =>
    app.request(path + '/' + action, { method: 'POST', body, cookie });
  const { token } = room.invitation;
  const visitors = await Promise.all([1, 2].map(async () => {
    const response = await post('join', { token }, '');
    assert.equal(response.status, 200);
    const { state, requestId } = await response.json();
    assert.equal(state, 'pending');
    return { requestId, cookie: response.headers.get('set-cookie').split(';')[0] };
  }));
  assert.notEqual(visitors[0].requestId, visitors[1].requestId);
  for (const visitor of visitors) {
    assert.equal((await post('approve', { requestId: visitor.requestId }, visitor.cookie)).status, 401);
    assert.equal((await app.request(path, { cookie: visitor.cookie })).status, 401);
  }
  const approvals = await Promise.all(visitors.map(({ requestId }) => post('approve', { requestId })));
  assert.deepEqual(approvals.map(response => response.status).sort(), [200, 409]);
  const approved = approvals.findIndex(response => response.status === 200);
  const winner = visitors[approved].cookie;
  const other = visitors[1 - approved].cookie;
  const status = cookie => app.request(path + '/join', { cookie }).then(response => response.json());
  assert.equal((await status(winner)).room.mediaUrl, null);
  assert.equal((await status(other)).state, 'full');
  const lateArrival = await post('join', { token }, '');
  assert.deepEqual(await lateArrival.json(), { state: 'full' });
  assert.equal(lateArrival.headers.get('set-cookie'), null);
  download.resolve();
  await app.status(host, room.id, 'ready');
  for (const cookie of [undefined, other]) {
    for (const method of ['GET', 'HEAD']) {
      assert.equal((await app.request(media, { cookie, method })).status, 401);
      assert.equal((await app.request(media, { cookie, method, headers: { Range: 'bytes=1-2' } })).status, 401);
    }
  }
  const response = await app.request(media, { cookie: winner, headers: { Range: 'bytes=1-2' } });
  assert.equal(response.status, 206);
  assert.equal(await response.text(), 'bc');
  const [, otherRoom] = await app.submit(host, source + '?p=2');
  assert.equal((await app.request('/media/' + otherRoom.id + '.mp4', { cookie: winner })).status, 401);
});

test('invitation rotation, revocation and expiry invalidate pending requests', async t => {
  let now = 1_000_000;
  const app = await setup(t, async ({ output }) => {
    await writeFile(output, 'synthetic data');
    return 5;
  }, { now: () => now });
  const host = await app.login();
  const [, room] = await app.submit(host);
  const path = '/api/rooms/' + room.id;
  const post = (action, body, cookie) =>
    app.request(path + '/' + action, { method: 'POST', body, cookie });
  const generate = async () => (await (await post('invitation', { action: 'generate' }, host)).json()).invitation;
  const join = async token => {
    const response = await post('join', { token });
    return { ...(await response.json()), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  const verifyRevoked = async (token, { requestId, cookie }) => {
    assert.equal((await join(token)).state, 'expired');
    const status = await app.request(path + '/join', { cookie });
    assert.deepEqual(await status.json(), { state: 'expired' });
    assert.match(status.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal((await post('approve', { requestId }, host)).status, 409);
  };

  const first = room.invitation;
  assert.equal(first.expiresAt - now, 30 * 60_000);
  const firstRequest = await join(first.token);
  assert.equal(firstRequest.state, 'pending');
  const replacement = await generate();
  assert.ok(replacement.token !== first.token);
  await verifyRevoked(first.token, firstRequest);
  const replacementRequest = await join(replacement.token);
  assert.equal(replacementRequest.state, 'pending');
  assert.equal((await post('invitation', { action: 'revoke' }, host)).status, 200);
  await verifyRevoked(replacement.token, replacementRequest);
  const [, revokedRoom] = await app.submit(host);
  assert.equal(revokedRoom.id, room.id);
  assert.equal(revokedRoom.invitation, null);

  const expiring = await generate();
  const expiringRequest = await join(expiring.token);
  assert.equal(expiringRequest.state, 'pending');
  now = expiring.expiresAt;
  await verifyRevoked(expiring.token, expiringRequest);
  const [, expiredRoom] = await app.submit(host);
  assert.equal(expiredRoom.id, room.id);
  assert.equal(expiredRoom.invitation, null);
});

test('approved session persists across restart, then room end revokes access and cleanup removes media', async t => {
  let now = 1_000_000;
  const retentionMs = 1000;
  const app = await setup(t, async ({ output }) => {
    await writeFile(output, 'synthetic data');
    return 5;
  }, { now: () => now, retentionMs });
  let host = await app.login();
  const [, room] = await app.submit(host);
  const path = '/api/rooms/' + room.id;
  const { mediaUrl } = await app.status(host, room.id, 'ready');
  const post = (action, body, cookie = host) =>
    app.request(path + '/' + action, { method: 'POST', body, cookie });
  const invitationResponse = await post('invitation', { action: 'generate' });
  const { invitation } = await invitationResponse.json();
  const apply = await post('join', { token: invitation.token }, '');
  const visitor = apply.headers.get('set-cookie').split(';')[0];
  const { requestId } = await apply.json();
  assert.equal((await post('approve', { requestId })).status, 200);

  now = invitation.expiresAt;
  await app.restart();
  host = await app.login();
  const range = { Range: 'bytes=0-1' };
  assert.equal((await app.request(mediaUrl, { cookie: visitor, headers: range })).status, 206);
  assert.equal((await post('end', {})).status, 200);
  assert.deepEqual(await (await post('join', { token: invitation.token }, '')).json(), { state: 'ended' });
  assert.deepEqual(await (await app.request(path + '/join', { cookie: visitor })).json(), { state: 'ended' });
  assert.equal((await app.request(mediaUrl, { cookie: host, headers: range })).status, 410);
  assert.equal((await app.request(mediaUrl, { cookie: visitor, headers: range })).status, 401);
  const mediaFile = join(app.dataDir, mediaUrl);
  await access(mediaFile);
  const [created, replacement] = await app.submit(host);
  assert.equal(created, 201);
  assert.notEqual(replacement.id, room.id);

  now += retentionMs;
  await app.restart();
  host = await app.login();
  assert.equal((await app.request(path, { cookie: host })).status, 404);
  await assert.rejects(access(mediaFile), { code: 'ENOENT' });
});

test('ending a room during download cancels the import and frees the queue', async t => {
  const cancelled = Promise.withResolvers();
  let attempts = 0;
  const app = await setup(t, async ({ output, signal }) => {
    if (++attempts === 1) {
      try {
        await setTimeout(2000, undefined, { signal });
      } catch (error) {
        cancelled.resolve();
        throw error;
      }
    }
    await writeFile(output, 'synthetic data');
    return 5;
  });
  const host = await app.login();
  const [, room] = await app.submit(host);
  await app.status(host, room.id, 'downloading');
  const path = '/api/rooms/' + room.id;
  assert.equal((await app.request(path + '/end', { method: 'POST', body: {}, cookie: host })).status, 200);
  const [created, replacement] = await app.submit(host);
  assert.equal(created, 201);
  await app.status(host, replacement.id, 'ready');
  await cancelled.promise;
  await assert.rejects(access(join(app.dataDir, 'media', room.id + '.mp4')), { code: 'ENOENT' });
});

test('ending a room interrupts a media transfer already in progress', { timeout: 5000 }, async t => {
  const app = await setup(t, async ({ output }) => {
    await writeFile(output, 'synthetic data');
    await truncate(output, 32 * 1024 * 1024);
    return 5;
  });
  const host = await app.login();
  const [, room] = await app.submit(host);
  const ready = await app.status(host, room.id, 'ready');
  const response = await app.request(ready.mediaUrl, { cookie: host, headers: { Range: 'bytes=0-' } });
  assert.equal(response.status, 206);
  const media = response.body.getReader();
  assert.ok((await media.read()).value.length > 0);

  const end = await app.request('/api/rooms/' + room.id + '/end', { method: 'POST', body: {}, cookie: host });
  assert.equal(end.status, 200);
  await assert.rejects(async () => {
    while (!(await media.read()).done) {
      // Drain only after end, so the server cannot finish streaming before revocation.
    }
  }, TypeError);
});


test('only the host directs playback and both players must acknowledge the current target', async t => {
  let now = 1_000_000;
  const app = await setup(t, async ({ output }) => {
    await writeFile(output, 'synthetic media');
    return 120;
  }, { now: () => now });
  const host = await app.login();
  const [, room] = await app.submit(host);
  await app.status(host, room.id, 'ready');
  const path = '/api/rooms/' + room.id + '/';
  const post = (route, body, cookie = host) =>
    app.request(path + route, { method: 'POST', body, cookie });
  const { invitation } = await post('invitation', { action: 'generate' }).then(r => r.json());
  const joined = await post('join', { token: invitation.token }, '');
  const { requestId } = await joined.json();
  const visitor = joined.headers.get('set-cookie').split(';')[0];

  const playerIds = {
    host: '00000000-0000-4000-8000-000000000001',
    visitor: '00000000-0000-4000-8000-000000000002',
  };
  const send = (role, action, fields, cookie = role === 'host' ? host : visitor) =>
    post('playback', { role, playerId: playerIds[role], action, ...fields }, cookie);

  assert.equal((await send('visitor', 'observe')).status, 401);
  assert.equal((await post('approve', { requestId })).status, 200);
  const initial = await send('host', 'observe').then(r => r.json());
  const version = { epoch: initial.epoch, version: initial.version };
  assert.deepEqual(initial.ready, { host: false, visitor: false });
  assert.equal((await send('host', 'play', version)).status, 409);
  assert.equal((await send('host', 'seek', { ...version, position: 12 }, visitor)).status, 401);
  assert.equal((await send('visitor', 'seek', { ...version, position: 12 })).status, 403);
  for (const action of ['play', 'pause']) assert.equal((await send('visitor', action, version)).status, 403);

  assert.equal((await send('host', 'ready', { ...version, position: 0, claim: true })).status, 200);
  assert.equal((await send('visitor', 'ready', { ...version, position: 0, claim: true })).status, 200);
  const start = await send('host', 'play', version).then(r => r.json());
  assert.ok(start.startsAt > now);
  const following = await send('visitor', 'observe').then(r => r.json());
  assert.equal(following.startsAt, start.startsAt);
  assert.equal(following.version, start.version);

  now = start.startsAt + 500;
  const seeking = await send('host', 'seek', { ...version, version: start.version, position: 25 }).then(r => r.json());
  assert.equal(seeking.position, 25);
  assert.equal(seeking.startsAt, null);
  assert.deepEqual(seeking.ready, { host: false, visitor: false });
  const seekVersion = { ...version, version: seeking.version };
  assert.equal((await send('visitor', 'ready', { ...version, position: 0 })).status, 409);
  assert.equal((await send('visitor', 'ready', { ...seekVersion, position: 24 })).status, 409);
  const waiting = await send('host', 'ready', { ...seekVersion, position: 25 }).then(r => r.json());
  assert.equal(waiting.startsAt, null);
  const resumed = await send('visitor', 'ready', { ...seekVersion, position: 25 }).then(r => r.json());
  assert.ok(resumed.startsAt > now);

  now = resumed.startsAt + 750;
  const paused = await send('host', 'pause', { ...seekVersion, version: resumed.version }).then(r => r.json());
  assert.equal(paused.position, 25.75);
  assert.equal(paused.startsAt, null);
  assert.equal((await send('host', 'seek', { ...seekVersion, position: 95 })).status, 409);
  const stillPaused = await send('visitor', 'observe').then(r => r.json());
  assert.equal(stillPaused.position, 25.75);
  assert.equal(stillPaused.version, paused.version);

  const pausedVersion = { ...version, version: paused.version };
  await send('host', 'ready', { ...pausedVersion, position: 25.75 });
  await send('visitor', 'ready', { ...pausedVersion, position: 25.75 });
  const retryStart = await send('host', 'play', pausedVersion).then(r => r.json());
  const blocked = await send('visitor', 'blocked', { ...version, version: retryStart.version }).then(r => r.json());
  assert.equal(blocked.startsAt, null);
  assert.deepEqual(blocked.blocked, ['visitor']);
  assert.deepEqual(blocked.ready, { host: false, visitor: false });
  assert.equal((await send('visitor', 'ready', { ...version, version: retryStart.version, position: 25.75 })).status, 409);
  const blockedVersion = { ...version, version: blocked.version };
  await send('host', 'ready', { ...blockedVersion, position: 25.75 });
  const rearmed = await send('visitor', 'ready', { ...blockedVersion, position: 25.75 }).then(r => r.json());
  assert.ok(rearmed.startsAt > now);
  assert.deepEqual(rearmed.blocked, []);

  now = rearmed.startsAt + 250;
  const playingVersion = { epoch: rearmed.epoch, version: rearmed.version };
  const buffering = await send('visitor', 'unavailable', {
    ...playingVersion, reason: 'buffering', position: 25.9,
  }).then(r => r.json());
  assert.equal(buffering.position, 25.9);
  assert.equal(buffering.startsAt, null);
  assert.equal(buffering.wantsPlay, true);
  assert.deepEqual(buffering.ready, { host: false, visitor: false });
  assert.equal(buffering.waiting.visitor, 'buffering');

  // The host can cancel a start even when an interruption beat the pause to the server.
  const cancel = await send('host', 'pause', playingVersion);
  assert.equal(cancel.status, 200);
  const cancelled = await cancel.json();
  const firstSeek = await send('host', 'seek', { epoch: cancelled.epoch, version: cancelled.version, position: 55 })
    .then(r => r.json());
  const firstTarget = { epoch: firstSeek.epoch, version: firstSeek.version, position: 55 };
  const backgrounded = await send('visitor', 'unavailable', { ...firstTarget, reason: 'background' }).then(r => r.json());
  assert.equal(backgrounded.waiting.visitor, 'background');
  assert.equal((await send('visitor', 'ready', firstTarget)).status, 409);
  const latestSeek = await send('host', 'seek', { epoch: backgrounded.epoch, version: backgrounded.version, position: 70 })
    .then(r => r.json());
  assert.equal((await send('host', 'pause', playingVersion)).status, 409);
  assert.equal((await send('visitor', 'unavailable', { ...playingVersion, reason: 'buffering' })).status, 409);
  assert.equal((await send('visitor', 'ready', firstTarget)).status, 409);
  const latest = { epoch: latestSeek.epoch, version: latestSeek.version };
  await send('host', 'ready', { ...latest, position: 70 });
  await send('visitor', 'ready', { ...latest, position: 70 });
  const beforeDisconnect = await send('host', 'play', latest).then(r => r.json());
  now = beforeDisconnect.startsAt + 500;
  await send('visitor', 'observe', { ...latest, version: beforeDisconnect.version, position: 70.35 });
  await send('host', 'observe');
  now += 3_100;
  await send('host', 'observe');
  now += 900;
  const expired = await send('host', 'observe').then(r => r.json());
  assert.equal(expired.startsAt, null);
  assert.equal(expired.wantsPlay, true);
  assert.equal(expired.ownsSeat, true);
  assert.deepEqual(expired.ready, { host: false, visitor: false });
  assert.equal(expired.waiting.visitor, 'connection');
  assert.equal(expired.position, 70.35);
  const reconnect = { epoch: expired.epoch, version: expired.version, position: expired.position };
  await send('host', 'ready', reconnect);
  const afterDisconnect = await send('visitor', 'ready', reconnect).then(r => r.json());
  assert.ok(afterDisconnect.startsAt > now);

  const oldVisitorId = playerIds.visitor;
  playerIds.visitor = '00000000-0000-4000-8000-000000000003';
  const recovered = await send('visitor', 'recover', { previousPlayerId: oldVisitorId }).then(r => r.json());
  assert.equal(recovered.ownsSeat, true);
  assert.equal(recovered.startsAt, null);
  assert.equal(recovered.position, expired.position);
  assert.equal(recovered.wantsPlay, true);
  assert.deepEqual(recovered.ready, { host: false, visitor: false });
  assert.equal((await post('playback', {
    ...reconnect, role: 'visitor', playerId: oldVisitorId, action: 'ready',
  }, visitor)).status, 409);
  const refreshed = { epoch: recovered.epoch, version: recovered.version, position: recovered.position };
  await send('host', 'ready', refreshed);
  const afterRefresh = await send('visitor', 'ready', refreshed).then(r => r.json());
  assert.ok(afterRefresh.startsAt > now);

  now = afterRefresh.startsAt + 3_000;
  await send('host', 'observe');
  await send('visitor', 'observe');
  now += 3_000;
  const refreshedVersion = { epoch: afterRefresh.epoch, version: afterRefresh.version };
  const current = await send('host', 'observe').then(r => r.json());
  const interrupted = await send('visitor', 'unavailable', {
    ...refreshedVersion, reason: 'audio', position: 0,
  }).then(r => r.json());
  assert.equal(interrupted.startsAt, null);
  assert.equal(interrupted.waiting.visitor, 'audio');
  assert.deepEqual(interrupted.blocked, []);
  assert.ok(interrupted.position >= current.position,
    'An outlying visitor report must not rewind to the start of the room');
  assert.ok(Math.abs(interrupted.position - (current.position + 4)) < 0.00001,
    'A visitor report may only rewind within the recovery window');

  const interruptedVersion = { epoch: interrupted.epoch, version: interrupted.version };
  await send('host', 'ready', { ...interruptedVersion, position: interrupted.position });
  const restart = await send('visitor', 'ready', {
    ...interruptedVersion, position: interrupted.position,
  }).then(r => r.json());
  const restartVersion = { epoch: restart.epoch, version: restart.version };
  now = restart.startsAt + 350;
  await send('visitor', 'observe', { ...restartVersion, position: interrupted.position + 0.3 });
  await send('host', 'observe');
  now += 3_500;
  const earlyReconnect = await send('visitor', 'unavailable', {
    ...restartVersion, reason: 'connection', position: interrupted.position + 0.35,
  }).then(r => r.json());
  assert.equal(earlyReconnect.position, interrupted.position + 0.35,
    'A short disconnect must not advance past the frame last seen by the interrupted side');

  const nearEnd = await send('host', 'seek', {
    epoch: earlyReconnect.epoch, version: earlyReconnect.version, position: 119,
  }).then(r => r.json());
  const nearEndTarget = { epoch: nearEnd.epoch, version: nearEnd.version, position: 119 };
  await send('host', 'ready', nearEndTarget);
  const finishing = await send('visitor', 'ready', nearEndTarget).then(r => r.json());
  now = finishing.startsAt + 1_100;
  const terminalFrame = { ...nearEndTarget, position: 120, ended: true };
  const projectedEnd = await send('visitor', 'observe', { ...terminalFrame, ended: false }).then(r => r.json());
  assert.equal(projectedEnd.ended, false);
  assert.equal(projectedEnd.startsAt, finishing.startsAt);
  const hostFinished = await send('host', 'observe', terminalFrame).then(r => r.json());
  assert.equal(hostFinished.ended, false);
  const obsolete = await send('visitor', 'observe', { ...terminalFrame, version: finishing.version - 1 }).then(r => r.json());
  assert.equal(obsolete.ended, false);
  const ended = await send('visitor', 'observe', terminalFrame).then(r => r.json());
  assert.equal(ended.ended, true);
  assert.equal(ended.position, 120);
  assert.equal(ended.wantsPlay, false);
  assert.equal(ended.startsAt, null);
  const endTarget = { epoch: ended.epoch, version: ended.version, position: ended.position };
  await send('host', 'ready', endTarget);
  const readyAtEnd = await send('visitor', 'ready', endTarget).then(r => r.json());
  assert.equal(readyAtEnd.startsAt, null);
  assert.equal(readyAtEnd.ended, true);
  const replay = await send('host', 'play', endTarget).then(r => r.json());
  assert.equal(replay.ended, false);
  assert.equal(replay.position, 0);
  assert.equal(replay.wantsPlay, true);
  assert.equal(replay.startsAt, null, 'Both players must align at zero before starting again');
  const endpointSeek = await send('host', 'seek', {
    epoch: replay.epoch, version: replay.version, position: 120,
  }).then(r => r.json());
  assert.equal(endpointSeek.ended, false, 'Dragging to the endpoint is not natural completion');
  const seekBack = await send('host', 'seek', {
    epoch: endpointSeek.epoch, version: endpointSeek.version, position: 119,
  }).then(r => r.json());
  assert.equal(seekBack.position, 119);
  assert.equal(seekBack.wantsPlay, false);
});

test('backend-first release accepts published and upgraded Observe requests at the end', async t => {
  let now = 1_000_000;
  const webOrigin = 'https://web.fixture.test';
  const app = await setup(t, async ({ output }) => {
    await writeFile(output, 'synthetic media');
    return 3;
  }, { now: () => now, webOrigin, publicOrigin: 'https://api.fixture.test' });
  const postFromWeb = (path, body, cookie) =>
    app.request(path, { method: 'POST', body, cookie, headers: { Origin: webOrigin } });
  const loggedIn = await postFromWeb('/api/session', { password: fixturePassword });
  assert.equal(loggedIn.status, 204);
  const host = loggedIn.headers.get('set-cookie').split(';')[0];
  const pairs = [[], ['host'], ['visitor'], ['host', 'visitor']];
  for (const [index, upgraded] of pairs.entries()) {
    await t.test(upgraded.join(' + ') || 'published pages', async () => {
      const room = await postFromWeb('/api/rooms', { url: source + '?p=' + (index + 1) }, host)
        .then(response => response.json());
      await app.status(host, room.id, 'ready');
      const path = '/api/rooms/' + room.id + '/';
      const post = (route, body, cookie = host) => postFromWeb(path + route, body, cookie);
      const { invitation } = await post('invitation', { action: 'generate' }).then(response => response.json());
      const joined = await post('join', { token: invitation.token }, '');
      assert.equal(joined.status, 200);
      const { requestId } = await joined.json();
      const visitor = joined.headers.get('set-cookie').split(';')[0];
      const autoStart = upgraded.length === 1 && upgraded.includes('host');
      assert.equal((await post('approve', { requestId, ...(autoStart && { startPlayback: true }) })).status, 200);
      const ids = { host: randomUUID(), visitor: randomUUID() };
      const send = async (role, action, fields) => {
        const response = await post('playback', { role, playerId: ids[role], action, ...fields },
          role === 'host' ? host : visitor);
        assert.equal(response.status, 200);
        return response.json();
      };
      const { epoch, version } = await send('host', 'observe');
      let aligned;
      for (const role of ['host', 'visitor']) {
        aligned = await send(role, 'ready', { epoch, version, claim: true, position: 0,
          ...(upgraded.includes(role) ? { nativeEnd: true } : {}) });
      }
      const plan = autoStart ? aligned : await send('host', 'play', { epoch, version });
      assert.ok(plan.startsAt > now);
      assert.equal(plan.firstStartPending, false);
      const target = { epoch, version: plan.version };
      now = plan.startsAt + 1500;
      for (const role of ['host', 'visitor']) {
        await send(role, 'observe', { ...target, position: 1.5,
          ...(upgraded.includes(role) ? { ended: false, playing: true, sampledAt: 1500, observedAt: now } : {}) });
      }
      now = plan.startsAt + 3100;
      // The published page sends only role, playerId, action, epoch, version and position.
      for (const role of ['host', 'visitor']) {
        if (!upgraded.length && role === 'visitor') break;
        assert.equal((await send(role, 'observe', { ...target, position: 3 })).ended, false);
      }
      let result;
      if (!upgraded.length) result = await send('visitor', 'observe', { ...target, position: 3 });
      else for (const role of upgraded) {
        for (const bad of [{ position: 3000, playing: false }, { position: 3, playing: true }]) {
          assert.equal((await send(role, 'observe', { ...target, ended: true, ...bad })).ended, false);
          assert.equal((await send(role, 'observe', { ...target, position: 3 })).ended, false);
        }
        result = await send(role, 'observe', { ...target, position: 2.99, ended: true, playing: false,
          sampledAt: 3100, observedAt: now });
        if (!result.ended) await send(role, 'observe', { ...target, position: 3 });
      }
      assert.equal(result.ended, true);
      assert.equal(result.position, 3);
      assert.equal(result.wantsPlay, false);
    });
  }
});

test('a host pause can follow its committed seek without admitting obsolete or unrelated commands', async t => {
  const app = await setup(t, async ({ output }) => {
    await writeFile(output, 'synthetic media');
    return 120;
  }, { now: () => 1_000_000 });
  const host = await app.login();
  const [, room] = await app.submit(host);
  await app.status(host, room.id, 'ready');
  const post = (route, body, cookie = host) =>
    app.request('/api/rooms/' + room.id + '/' + route, { method: 'POST', body, cookie });
  const { invitation } = await post('invitation', { action: 'generate' }).then(r => r.json());
  const joined = await post('join', { token: invitation.token }, '');
  const { requestId } = await joined.json();
  const visitor = joined.headers.get('set-cookie').split(';')[0];
  assert.equal((await post('approve', { requestId })).status, 200);

  const originalHost = '00000000-0000-4000-8000-000000000001';
  const guest = '00000000-0000-4000-8000-000000000002';
  const reloadedHost = '00000000-0000-4000-8000-000000000003';
  const seekId = '00000000-0000-4000-8000-000000000004';
  const nextSeekId = '00000000-0000-4000-8000-000000000005';
  const send = (action, fields = {}, playerId = originalHost, role = 'host', cookie = host) =>
    post('playback', { role, action, playerId, ...fields }, cookie);
  const { epoch, version } = await send('observe').then(r => r.json());
  const initial = { epoch, version };
  assert.equal((await send('ready', { ...initial, position: 0, claim: true })).status, 200);
  assert.equal((await send('ready', { ...initial, position: 0, claim: true }, guest, 'visitor', visitor)).status, 200);
  const start = await send('play', initial).then(r => r.json());

  const seek = { epoch, version: start.version, position: 30, seekId };
  const applied = await send('seek', seek).then(r => r.json());
  assert.equal(applied.position, 30);
  assert.equal(applied.wantsPlay, true);
  const previous = { epoch, version: start.version };
  const followUp = { ...previous, afterSeekId: seekId };
  assert.equal((await send('pause', previous)).status, 409);
  assert.equal((await send('pause', { ...previous, afterSeekId: nextSeekId })).status, 409);
  assert.equal((await send('pause', { ...followUp, epoch: 'old-room' })).status, 409);
  assert.equal((await send('pause', followUp, reloadedHost)).status, 409);
  assert.equal((await send('pause', followUp, originalHost, 'host', visitor)).status, 401);
  assert.equal((await send('pause', followUp, guest, 'visitor', visitor)).status, 403);

  const afterFirst = { epoch, version: applied.version };
  const second = await send('seek', { ...afterFirst, position: 45, seekId: nextSeekId }).then(r => r.json());
  assert.equal(second.position, 45);
  assert.equal((await send('pause', followUp)).status, 409);

  const recovery = { previousPlayerId: seekId, fallbackPlayerIds: [originalHost] };
  assert.equal((await send('recover', { ...recovery, fallbackPlayerIds: ['not-a-player'] }, reloadedHost)).status, 400);
  assert.equal((await send('recover', { ...recovery, fallbackPlayerIds: originalHost }, reloadedHost)).status, 400);
  assert.equal((await send('recover', recovery, reloadedHost, 'host', visitor)).status, 401);
  assert.equal((await send('recover', recovery, reloadedHost, 'visitor', visitor)).status, 409);
  const recovered = await send('recover', recovery, reloadedHost).then(r => r.json());
  assert.equal(recovered.ownsSeat, true);
  assert.equal((await send('recover', recovery, reloadedHost)).status, 200);
  assert.equal((await send('recover', recovery, seekId)).status, 409);
  assert.equal((await send('pause', { ...afterFirst, afterSeekId: nextSeekId })).status, 409);
  const target = { epoch, version: recovered.version, position: 45 };
  assert.equal((await send('ready', target, reloadedHost)).status, 200);
  const scheduled = await send('ready', target, guest, 'visitor', visitor).then(r => r.json());
  assert.ok(scheduled.startsAt > 1_000_000);

  const latest = { ...afterFirst, afterSeekId: nextSeekId };
  const response = await send('pause', latest, reloadedHost);
  assert.equal(response.status, 200);
  const paused = await response.json();
  assert.equal(paused.wantsPlay, false);
  assert.equal(paused.startsAt, null);
  assert.equal(paused.position, 45);
  assert.equal((await send('pause', latest, reloadedHost)).status, 409);
  assert.equal((await send('ready', target, guest, 'visitor', visitor)).status, 409);
});


test('only a later generation in the authorized recovery lineage can take the seat', async t => {
  const app = await setup(t, async ({ output }) => {
    await writeFile(output, 'synthetic media');
    return 120;
  });
  const cookie = await app.login();
  const [, room] = await app.submit(cookie);
  await app.status(cookie, room.id, 'ready');
  const post = (body, hostCookie = cookie) =>
    app.request('/api/rooms/' + room.id + '/playback', { method: 'POST', body: { role: 'host', ...body }, cookie: hostCookie });
  const first = randomUUID();
  const second = randomUUID();
  const third = randomUUID();
  const { epoch, version } = await post({ action: 'observe', playerId: first }).then(r => r.json());
  assert.equal((await post({ action: 'ready', playerId: first, epoch, version, position: 0, claim: true })).status, 200);
  const recover = { action: 'recover', playerId: second, recoveryId: first, recoveryGeneration: 10 };
  assert.equal((await post(recover, '')).status, 401);
  assert.equal((await post({ ...recover, recoveryId: randomUUID() })).status, 409);
  assert.equal((await post({ ...recover, recoveryGeneration: 0 })).status, 400);
  assert.equal((await post({ ...recover, recoveryGeneration: 1.5 })).status, 400);
  assert.equal((await post(recover)).status, 200);
  assert.equal((await post(recover)).status, 200);
  assert.equal((await post({ ...recover, recoveryGeneration: 9 })).status, 409);
  assert.equal((await post({ ...recover, playerId: third })).status, 409);
  assert.equal((await post({ ...recover, playerId: third, recoveryGeneration: 11 })).status, 200);
  assert.equal((await post(recover)).status, 409);
  const reply = await post({ action: 'observe', playerId: third });
  assert.equal((await reply.json()).ownsSeat, true);
});

test('approval during import starts once and cancellation takes precedence over ready and replayed approval', async t => {
  const imported = Promise.withResolvers();
  t.after(imported.resolve);
  const app = await setup(t, async ({ output, signal }) => {
    await Promise.race([imported.promise, new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))]);
    await writeFile(output, 'synthetic media');
    return 120;
  });
  const host = await app.login();
  const [, room] = await app.submit(host);
  const path = '/api/rooms/' + room.id + '/';
  const post = (route, body, cookie = host) => app.request(path + route, { method: 'POST', body, cookie });
  const joined = await post('join', { token: room.invitation.token }, '');
  const { requestId } = await joined.json();
  const visitor = joined.headers.get('set-cookie').split(';')[0];
  const hostPlayer = randomUUID();
  const visitorPlayer = randomUUID();
  assert.equal((await post('approve', { requestId: randomUUID() })).status, 409);
  assert.equal((await app.request(path.slice(0, -1), { cookie: host }).then(r => r.json())).firstStartPending, false);
  const approval = { requestId, startPlayback: true };
  const approved = await post('approve', approval).then(r => r.json());
  assert.equal(approved.firstStartPending, true);
  assert.notEqual(approved.status, 'ready');
  assert.equal((await post('cancel-start', { playerId: hostPlayer }, visitor)).status, 401);
  assert.equal((await post('cancel-start', { playerId: hostPlayer }).then(r => r.json())).firstStartPending, false);
  imported.resolve();
  await app.status(host, room.id, 'ready');
  assert.equal((await post('approve', approval).then(r => r.json())).firstStartPending, false);
  const initial = await post('playback', { playerId: hostPlayer, role: 'host', action: 'observe' }).then(r => r.json());
  const ready = { action: 'ready', epoch: initial.epoch, version: initial.version, position: 0, claim: true };
  await post('playback', { ...ready, playerId: hostPlayer, role: 'host' });
  const aligned = await post('playback', { ...ready, playerId: visitorPlayer, role: 'visitor' }, visitor).then(r => r.json());
  assert.deepEqual(aligned.ready, { host: true, visitor: true });
  assert.equal(aligned.wantsPlay, false);
  assert.equal(aligned.startsAt, null);
});

test('early approval binds to the first R2 source and retires when it expires', async t => {
  for (const observed of [false, true]) await t.test(observed ? 'after playback observation' : 'before playback observation', async t => {
    const storage = await startR2Fixture();
    t.after(storage.close);
    const imported = Promise.withResolvers();
    t.after(imported.resolve);
    let now = Date.now();
    const app = await setup(t, async ({ output }) => {
      await imported.promise;
      await writeFile(output, 'synthetic media');
      return 60;
    }, { r2Media: createR2Media(storage.options), now: () => now });
    const host = await app.login();
    const [, room] = await app.submit(host);
    const path = '/api/rooms/' + room.id;
    const post = (route, body, cookie = host) => app.request(path + '/' + route, { method: 'POST', body, cookie });
    const joined = await post('join', { token: room.invitation.token }, '');
    const visitor = joined.headers.get('set-cookie').split(';')[0];
    const { requestId } = await joined.json();
    const approval = { requestId, startPlayback: true };
    const pending = await post('approve', approval).then(r => r.json());
    assert.equal(pending.mediaUrl, null);
    assert.equal(pending.firstStartPending, true);
    const observe = { action: 'observe', role: 'host', playerId: randomUUID() };
    assert.equal((await post('playback', observe)).status, 404);
    imported.resolve();

    const ready = await app.status(host, room.id, 'ready');
    assert.equal(ready.mediaPublic, true);
    const invite = await app.request(path + '/join', { cookie: visitor }).then(r => r.json());
    assert.equal(invite.room.mediaUrl, ready.mediaUrl);
    assert.equal(invite.room.firstStartPending, true);
    const first = observed && await post('playback', observe).then(r => r.json());
    if (first) assert.equal(first.firstStartPending, true);

    storage.remove(ready.mediaUrl);
    now += 60_000;
    const expired = await app.status(host, room.id, 'media-expired');
    assert.equal(expired.firstStartPending, false);
    assert.equal((await post('playback', observe)).status, 404);
    assert.equal((await post('retry', { attempt: expired.attempt })).status, 200);
    const replacement = await app.status(host, room.id, 'ready');
    assert.notEqual(replacement.mediaUrl, ready.mediaUrl);
    assert.equal((await post('approve', approval).then(r => r.json())).firstStartPending, false);
    const next = await post('playback', observe).then(r => r.json());
    if (first) assert.notEqual(next.epoch, first.epoch);
    assert.equal(next.wantsPlay, false);
  });
});

test('buffering after first release requires new confirmation over playback HTTP', async t => {
  let now = 1000;
  const app = await setup(t, async ({ output }) => {
    await writeFile(output, 'synthetic media');
    return 1;
  }, { now: () => now });
  const host = await app.login();
  const [, room] = await app.submit(host);
  await app.status(host, room.id, 'ready');
  const path = '/api/rooms/' + room.id + '/';
  const post = (route, body, cookie = host) => app.request(path + route, { method: 'POST', body, cookie });
  const joined = await post('join', { token: room.invitation.token }, '');
  const { requestId } = await joined.json();
  const visitor = joined.headers.get('set-cookie').split(';')[0];
  assert.equal((await post('approve', { requestId, startPlayback: true })).status, 200);
  const ids = { host: randomUUID(), visitor: randomUUID() };
  const send = async (role, action, fields = {}) => {
    const response = await post('playback', { role, playerId: ids[role], action, ...fields }, role === 'host' ? host : visitor);
    assert.equal(response.status, 200);
    return response.json();
  };
  const { epoch, version } = await send('host', 'observe');
  const target = { epoch, version, position: 0, claim: true, nativeEnd: true };
  await send('host', 'ready', target);
  const armed = await send('visitor', 'ready', target);
  const proof = { ...target, startAcknowledgment: armed.startsAt, startConfirmation: armed.startsAt };
  await send('host', 'observe', proof);
  await send('visitor', 'observe', proof);
  assert.equal((await send('host', 'observe', proof)).startConfirmed, true);
  for (now += 1000; now < armed.startsAt; now += 1000) {
    for (const role of ['host', 'visitor']) await send(role, 'observe', proof);
  }
  now = armed.startsAt;
  const released = await send('host', 'observe', proof);
  assert.equal(released.awaitingStart, false);
  assert.equal(released.firstStartPending, true);
  assert.deepEqual(released.advancing, { host: false, visitor: false });
  now += 100;
  const held = await send('host', 'unavailable', { ...target, reason: 'buffering' });
  assert.equal(held.startsAt, null);
  assert.equal(held.position, 0);
  const retry = { ...target, version: held.version };
  await send('host', 'ready', { ...retry, nativeEnd: undefined });
  const scheduled = await send('visitor', 'ready', retry);
  assert.deepEqual(scheduled.ready, { host: true, visitor: true });
  assert.equal(scheduled.awaitingStart, true);
  assert.equal(scheduled.startConfirmed, false);
  for (const role of ['host', 'visitor']) {
    const stale = await send(role, 'observe', proof);
    assert.equal(stale.startAcknowledged, false);
    assert.equal(stale.startConfirmed, false);
  }
  const current = { ...retry, startAcknowledgment: scheduled.startsAt, startConfirmation: scheduled.startsAt };
  assert.equal((await send('host', 'observe', current)).startConfirmed, false);
  assert.equal((await send('visitor', 'observe', current)).startConfirmed, false);
  assert.equal((await send('host', 'observe', current)).startConfirmed, true);
});
