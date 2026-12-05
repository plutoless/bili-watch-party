import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { webkit } from 'playwright';
import { startServer } from '../src/server.js';
import { startSplitFixture } from './split-browser-fixture.js';

const password = 'synthetic-pairing-test-password';
const source = 'https://www.bilibili.com/video/BV1TDyazeEuY';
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
      dataDir: join(directory, 'data'), port: 0, password, webOrigin, publicOrigin: apiOrigin,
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
    let pageErrors = 0;
    for (const page of [host, guest]) page.on('pageerror', () => { pageErrors++; });
    const expectText = (page, selector, text) => page.locator(selector).filter({ hasText: text }).waitFor();
    const stableEntry = webOrigin + '/pair';
    const apiPost = (page, path, data) =>
      page.request.post(apiOrigin + path, { headers: { Origin: webOrigin }, data });
    const mediaStatus = async (page, id) =>
      (await page.request.head(apiOrigin + '/media/' + id + '.mp4', { headers: { Origin: webOrigin } })).status();

    const legacyApp = webOrigin + '/app.js';
    await host.route(legacyApp, route => route.abort());
    await host.goto(webOrigin);
    await host.getByLabel('房主密码').fill(password);
    await host.getByRole('button', { name: '登录' }).click();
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
      return host.url();
    }
    const firstRoom = await createViewing();
    const latestRoom = await createViewing();
    assert.notEqual(latestRoom, firstRoom);
    await guest.goto(stableEntry);
    await guest.waitForURL(latestRoom);
    await expectText(guest, '#title', 'Synthetic film');
    await guest.reload();
    await expectText(guest, '#room-role', '访客');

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
    await host.getByLabel('房主密码').fill(password);
    await host.getByRole('button', { name: '登录' }).click();
    await openPairing();
    await expectText(host, '#pairing-status', '还没有配对的搭档');
    assert.equal(pageErrors, 0);
    t.diagnostic('Desktop WebKit ' + browser.version() + ', 1280 × 800, two independent contexts and loopback HTTPS origins');
  });
