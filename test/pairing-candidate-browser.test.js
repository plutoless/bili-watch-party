import { issueEnrollment } from './host-enrollment-fixture.js';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { promisify } from 'node:util';
import { webkit } from 'playwright';
import { createR2Media } from '../src/r2-media.js';
import { startServer } from '../src/server.js';
import { startR2Fixture } from './r2-fixture.js';
import { createLoopbackTls, startSplitFixture } from './split-browser-fixture.js';

const source = 'https://www.bilibili.com/video/BV1TDyazeEuY';
const run = promisify(execFile);
const releaseSha = execFileSync('git', ['rev-parse', 'HEAD'], {
  cwd: new URL('../', import.meta.url), encoding: 'utf8',
}).trim();

test('the split HTTPS candidate preserves Pairing and legacy invitations in independent desktop WebKit sessions',
  { timeout: 45_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'watch-party-pairing-candidate-'));
    let fixture;
    let app;
    let browser;
    t.after(async () => {
      try {
        await browser?.close();
        await fixture?.close();
        await app?.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    fixture = await startSplitFixture(directory, { hostReleaseSha: releaseSha });
    const { apiOrigin, webOrigin } = fixture;
    app = await startServer({
      dataDir: join(directory, 'data'), port: 0, webOrigin, publicOrigin: apiOrigin,
      async importVideo({ output, update }) {
        update({ title: 'Synthetic film' });
        await writeFile(output, 'Synthetic protected media');
        return 24;
      },
    });
    fixture.bind(app);
    browser = await webkit.launch();
    const options = { ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } };
    const [host, guest] = await Promise.all([browser.newPage(options), browser.newPage(options)]);
    const pageErrors = [];
    for (const page of [host, guest]) page.on('pageerror', error => pageErrors.push({ path: new URL(page.url()).pathname.replace(/(?<=\/rooms\/)[^/]+/, ':id'), message: error.message }));
    const expectText = (page, selector, text) => page.locator(selector).filter({ hasText: text }).waitFor();
    const stableEntry = webOrigin + '/pair';
    const apiPost = (page, path, data) =>
      page.request.post(apiOrigin + path, { headers: { Origin: webOrigin }, data });
    const mediaStatus = async (page, id) =>
      (await page.request.head(apiOrigin + '/media/' + id + '.mp4', { headers: { Origin: webOrigin } })).status();

    const legacyApp = webOrigin + '/app.js';
    await host.route(legacyApp, route => route.abort());
    await host.goto(webOrigin);
    await host.goto(webOrigin + '/#host-enrollment=' + issueEnrollment(join(directory, 'data')));
    const openPairing = () => host.getByRole('button', { name: '房主 · 搭档管理' }).press('Enter');
    const pairing = host.getByRole('dialog', { name: '搭档管理' });
    const pairUrl = pairing.getByLabel('搭档链接');
    const closePairing = () => pairing.getByRole('button', { name: '关闭搭档管理' }).click();
    await openPairing();
    await pairing.getByRole('button', { name: '生成配对邀请' }).click();
    await pairUrl.waitFor();
    const obsolete = await pairUrl.inputValue();
    await pairing.getByRole('button', { name: '更换配对邀请' }).click();
    await pairUrl.waitFor();
    await host.waitForFunction(previous => document.querySelector('#pairing-url').value !== previous, obsolete);
    const invitation = await pairUrl.inputValue();

    // These routes must use the opt-in build's entrypoints even with the legacy app unavailable.
    await guest.route(legacyApp, route => route.abort());
    await guest.goto(obsolete);
    await expectText(guest, '#entry-error', '已使用、过期或被撤销');
    assert.equal(guest.url() === obsolete, true, 'an obsolete Pairing fragment remains for refresh');
    await guest.reload();
    await expectText(guest, '#entry-error', '已使用、过期或被撤销');
    // The server commits redemption, but the browser loses the reply and reloads
    // the original fragment. The saved attempt must recover the same request.
    const pairingApi = apiOrigin + '/api/pairing/entry';
    let committed;
    const loseReply = async route => {
      const reply = await route.fetch({ headers: await route.request().allHeaders() });
      if (reply.ok()) committed = (await reply.json()).requestId;
      await route.abort('failed');
    };
    await guest.route(pairingApi, loseReply, { times: 1 });
    await guest.goto(invitation);
    await expectText(guest, '#entry-error', '暂时无法连接服务');
    assert.equal(guest.url() === invitation, true, 'the fragment remains when redemption is unconfirmed');
    assert.equal(typeof committed, 'string');
    await guest.reload();
    await expectText(guest, '#entry-status', '等待房主批准配对');
    assert.equal(guest.url(), stableEntry);
    const pending = await guest.locator('#entry-status').textContent();
    assert.ok(pending.includes(committed.slice(0, 8)));
    await guest.reload();
    await expectText(guest, '#entry-status', pending);
    await pairing.getByRole('button', { name: '批准配对' }).click();
    await expectText(guest, '#entry-status', '已配对，等待房主新建观影');
    await pairUrl.waitFor();
    assert.equal(await pairUrl.inputValue(), stableEntry);
    await closePairing();

    await guest.goto('about:blank');
    await guest.unroute(legacyApp);
    await host.unroute(legacyApp);
    async function createViewing() {
      await host.goto(webOrigin);
      await host.getByLabel('粘贴 B 站视频链接').fill(source);
      await host.getByRole('button', { name: '新建观影' }).click();
      await host.waitForURL(/\/rooms\/[a-f0-9-]+$/);
      await expectText(host, '.room-presentation #room-role', '房主');
      return host.url();
    }
    const firstRoom = await createViewing();
    const latestRoom = await createViewing();
    assert.notEqual(latestRoom, firstRoom);
    await guest.goto(stableEntry);
    await guest.waitForURL(latestRoom);
    await expectText(guest, '#title', 'Synthetic film');
    await expectText(guest, '.room-presentation #room-role', '访客');
    await guest.reload();
    await expectText(guest, '.room-presentation #room-role', '访客');

    await host.goto(webOrigin);
    await openPairing();
    await pairing.getByRole('button', { name: '撤销配对' }).click();
    await expectText(host, '#pairing-status', '还没有配对的搭档');
    await expectText(guest, '#status', '请使用已配对的浏览器');
    await guest.reload();
    await expectText(guest, '#status', '请使用已配对的浏览器');
    assert.equal(await mediaStatus(guest, latestRoom.split('/').at(-1)), 401);
    await guest.goto(invitation);
    await expectText(guest, '#entry-error', '已使用、过期或被撤销');
    await guest.goto(stableEntry);
    await expectText(guest, '#entry-status', '此浏览器尚未配对');

    // Seed a Room with the existing one-time invitation contract.
    const created = await apiPost(host, '/api/rooms', { url: source });
    assert.equal(created.status(), 201);
    const room = await created.json();
    const roomApi = '/api/rooms/' + room.id;
    const inviteUrl = webOrigin + '/invite/' + room.id;
    const rotate = async action => (await apiPost(host, roomApi + '/invitation', { action })).json();
    await rotate('revoke');
    const { invitation: current } = await rotate('generate');
    await guest.route(legacyApp, route => route.abort());
    await guest.goto(inviteUrl + '#' + room.invitation.token);
    await expectText(guest, '#status', '邀请已过期或失效');
    assert.equal(guest.url(), inviteUrl);
    await guest.reload();
    await expectText(guest, '#status', '邀请已过期或失效');
    assert.equal(await mediaStatus(guest, room.id), 401);
    await guest.goto(inviteUrl + '#' + current.token);
    await expectText(guest, '#status', '等待房主批准');
    assert.equal(guest.url(), inviteUrl);
    const requestCode = await guest.locator('#request-code').textContent();
    await guest.reload();
    await expectText(guest, '#request-code', requestCode);
    await rotate('revoke');
    await expectText(guest, '#status', '邀请已过期或失效');
    assert.equal(await mediaStatus(guest, room.id), 401);

    const { invitation: replacement } = await rotate('generate');
    await guest.goto(inviteUrl + '#' + replacement.token);
    await expectText(guest, '#status', '等待房主批准');
    await guest.waitForURL(inviteUrl);
    const pendingRoom = await (await host.request.get(apiOrigin + roomApi)).json();
    const approved = await apiPost(host, roomApi + '/approve', { requestId: pendingRoom.requests[0].id });
    assert.equal(approved.status(), 200);
    await guest.locator('#status[data-status="ready"]').waitFor();
    await expectText(guest, '#title', 'Synthetic film');
    assert.equal(guest.url(), inviteUrl);
    await guest.locator('#player').waitFor();
    assert.equal(await mediaStatus(guest, room.id), 200);
    await guest.reload();
    await guest.locator('#status[data-status="ready"]').waitFor();
    await guest.locator('#player').waitFor();

    await rotate('revoke');
    await guest.reload();
    await guest.locator('#status[data-status="ready"]').waitFor();
    assert.equal(await mediaStatus(guest, room.id), 200, 'an approved legacy seat survives invitation revocation');
    assert.equal((await apiPost(host, roomApi + '/end', {})).status(), 200);
    await expectText(guest, '#status', '房间已结束');
    await guest.locator('#player').waitFor({ state: 'hidden' });
    assert.ok([401, 410].includes(await mediaStatus(guest, room.id)));

    await closePairing();
    await host.context().clearCookies();
    await openPairing();
    await host.getByRole('heading', { name: '授权此浏览器' }).waitFor();
    await host.goto(webOrigin + '/#host-enrollment=' + issueEnrollment(join(directory, 'data')));
    await openPairing();
    await expectText(host, '#pairing-status', '还没有配对的搭档');
    assert.deepEqual(pageErrors, []);
    t.diagnostic('Desktop WebKit ' + browser.version() + ', 1280 × 800, two independent contexts and loopback HTTPS origins');
  });

test('React invitation rotation orders redemption cookies before public media handoff',
  { timeout: 45_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'watch-party-invitation-candidate-'));
    const trusted = getCACertificates('default');
    const first = Promise.withResolvers();
    const releaseFirst = Promise.withResolvers();
    const second = Promise.withResolvers();
    const releaseSecond = Promise.withResolvers();
    let storage;
    let fixture;
    let app;
    let browser;
    t.after(async () => {
      releaseFirst.resolve();
      releaseSecond.resolve();
      try {
        await browser?.close();
        await fixture?.close();
        await app?.close();
        await storage?.close();
      } finally {
        setDefaultCACertificates(trusted);
        await rm(directory, { recursive: true, force: true });
      }
    });

    const tls = await createLoopbackTls(directory);
    setDefaultCACertificates([...trusted, tls.cert.toString()]);
    storage = await startR2Fixture({ tls });
    const mediaOrigin = storage.options.publicOrigin;
    let joinPath;
    let redemptions = 0;
    fixture = await startSplitFixture(directory, {
      tls, mediaOrigin, hostReleaseSha: releaseSha,
      beforeApiHeaders(request, responseHeaders) {
        if (request.method !== 'POST' || request.url !== joinPath) return;
        if (++redemptions === 1) {
          first.resolve(responseHeaders['set-cookie']?.[0]?.split(';')[0]);
          return releaseFirst.promise;
        }
        if (redemptions === 2) {
          second.resolve(request.headers.cookie);
          return releaseSecond.promise;
        }
      },
    });
    const { apiOrigin, webOrigin } = fixture;
    app = await startServer({
      dataDir: join(directory, 'data'), port: 0, webOrigin, publicOrigin: apiOrigin,
      r2Media: createR2Media({ ...storage.options, webOrigin }),
      async importVideo({ output, signal, update }) {
        update({ title: 'Synthetic public film' });
        await run(process.env.FFMPEG_PATH ?? 'ffmpeg', [
          '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24',
          '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '2',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', output,
        ], { signal, timeout: 10_000 });
        return 2;
      },
    });
    fixture.bind(app);
    browser = await webkit.launch();
    const options = { ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } };
    const [host, guest] = await Promise.all([browser.newPage(options), browser.newPage(options)]);
    const apiPost = (page, path, data) =>
      page.request.post(apiOrigin + path, { headers: { Origin: webOrigin }, data });
    assert.equal((await apiPost(host, '/api/session', { enrollment: issueEnrollment(join(directory, 'data')) })).status(), 204);
    const created = await apiPost(host, '/api/rooms', { url: source });
    assert.equal(created.status(), 201);
    const room = await created.json();
    const roomApi = '/api/rooms/' + room.id;
    joinPath = roomApi + '/join';
    const inviteUrl = webOrigin + '/invite/' + room.id;
    const hostRoom = async () => (await host.request.get(apiOrigin + roomApi)).json();
    const pendingStatus = '#status[data-status="pending"]';

    await guest.route(webOrigin + '/app.js', route => route.abort());
    await guest.goto(inviteUrl + '#' + room.invitation.token);
    const oldCookie = await first.promise;
    assert.ok(oldCookie, 'the committed response issued a visitor cookie');
    const firstRoom = await hostRoom();
    assert.equal(firstRoom.requests.length, 1);
    const staleRequest = firstRoom.requests[0].id;
    const rotation = await apiPost(host, roomApi + '/invitation', { action: 'generate' });
    assert.equal(rotation.status(), 200);
    const { invitation: replacement } = await rotation.json();

    await guest.evaluate(token => new Promise(resolve => {
      window.addEventListener('hashchange', () => requestAnimationFrame(() => resolve()), { once: true });
      location.hash = token;
    }), replacement.token);
    assert.equal(redemptions, 1, 'the replacement waits while the first redemption headers are held');
    const guestCookies = await guest.context().cookies(apiOrigin);
    assert.equal(guestCookies.some(cookie => oldCookie.startsWith(cookie.name + '=')), false);

    releaseFirst.resolve();
    const carriedCookie = await second.promise;
    assert.ok(carriedCookie?.split('; ').includes(oldCookie), 'the replacement sent the first redemption cookie');
    // Keep the second response held across a paint so the stale response cannot hide behind the winning render.
    await guest.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok(guest.url() === inviteUrl + '#' + replacement.token, 'the stale response left the new fragment intact');
    assert.equal(await guest.locator('#status').getAttribute('data-status'), 'queued');
    assert.equal(await guest.locator('#request-code').isVisible(), false);
    const nextRoom = await hostRoom();
    assert.equal(nextRoom.requests.length, 1);
    const winningRequest = nextRoom.requests[0].id;
    assert.notEqual(winningRequest, staleRequest);
    releaseSecond.resolve();
    await guest.waitForURL(inviteUrl);
    await guest.locator(pendingStatus).waitFor();
    const requestCode = '申请编号 ' + winningRequest.slice(0, 8) + '（有多个申请时可用于核对）';
    assert.equal(await guest.locator('#request-code').textContent(), requestCode);
    const returning = guest.waitForResponse(response =>
      response.request().method() === 'GET' && response.url() === apiOrigin + joinPath);
    await guest.reload();
    assert.deepEqual(await (await returning).json(), { state: 'pending', requestId: winningRequest });
    await guest.locator(pendingStatus).waitFor();
    assert.equal(await guest.locator('#request-code').textContent(), requestCode);
    assert.equal(redemptions, 2);

    const approved = await apiPost(host, roomApi + '/approve', { requestId: winningRequest });
    assert.equal(approved.status(), 200);
    await guest.locator('#status[data-status="ready"]').waitFor();
    const { mediaPublic, mediaUrl } = await hostRoom();
    assert.equal(mediaPublic, true);
    assert.equal(new URL(mediaUrl).origin, mediaOrigin);
    const policy = await guest.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
    assert.ok(policy.split('; ').includes('media-src ' + apiOrigin + ' ' + mediaOrigin + ' blob:'));
    await guest.waitForFunction(url => {
      const video = document.querySelector('#video');
      return video.currentSrc === url && video.crossOrigin === 'anonymous' &&
        video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0;
    }, mediaUrl);
    assert.ok(storage.ranges.some(read => read.path === new URL(mediaUrl).pathname &&
      read.origin === webOrigin && read.end > read.start),
    'WebKit read the approved public media through its native element with CORS');

    const anonymous = await fetch(mediaUrl, { headers: { Range: 'bytes=0-0' } });
    assert.equal(anonymous.status, 206);
    assert.match(anonymous.headers.get('content-range') ?? '', /^bytes 0-0\/\d+$/);
    assert.equal((await anonymous.arrayBuffer()).byteLength, 1);

    // Knowing the public object URL enables a direct read, independently of Room admission.
    const stranger = await browser.newPage(options);
    let unexpectedMedia = 0;
    stranger.on('request', request => { if (new URL(request.url()).origin === mediaOrigin) unexpectedMedia++; });
    await stranger.route(webOrigin + '/app.js', route => route.abort());
    await stranger.goto(inviteUrl + '#' + room.invitation.token);
    await stranger.locator('#status[data-status="expired"]').waitFor();
    assert.equal(await stranger.locator('#video').getAttribute('src'), null);
    const deniedJoin = await stranger.request.get(apiOrigin + joinPath);
    assert.deepEqual(await deniedJoin.json(), { state: 'expired' });
    await stranger.unroute(webOrigin + '/app.js');
    await stranger.goto(webOrigin + '/rooms/' + room.id);
    await stranger.locator('#status[data-status="unauthorized"]').waitFor();
    assert.equal(await stranger.locator('#title').textContent(), '观影房间');
    assert.equal(await stranger.locator('#video').getAttribute('src'), null);
    const deniedRoom = await stranger.request.get(apiOrigin + roomApi);
    const deniedPlayback = await apiPost(stranger, roomApi + '/playback', {
      role: 'visitor', action: 'observe', playerId: crypto.randomUUID(),
    });
    for (const denied of [deniedRoom, deniedPlayback]) {
      assert.equal(denied.status(), 401);
      assert.deepEqual(Object.keys(await denied.json()), ['error']);
    }
    assert.equal(unexpectedMedia, 0);
    t.diagnostic('Desktop WebKit ' + browser.version() + ', independent contexts and loopback HTTPS media');
  });
