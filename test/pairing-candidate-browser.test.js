import { issueEnrollment } from './host-enrollment-fixture.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { webkit } from 'playwright';
import { startServer } from '../src/server.js';
import { startSplitFixture } from './split-browser-fixture.js';

const source = 'https://www.bilibili.com/video/BV1TDyazeEuY';
const releaseSha = execFileSync('git', ['rev-parse', 'HEAD'], {
  cwd: new URL('../', import.meta.url), encoding: 'utf8',
}).trim();

test('the split HTTPS frontend supports Pairing in independent desktop WebKit sessions',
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
    const mediaStatus = async (page, id) =>
      (await page.request.head(apiOrigin + '/media/' + id + '.mp4', { headers: { Origin: webOrigin } })).status();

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
    assert.equal(await mediaStatus(guest, latestRoom.split('/').at(-1)), 404);
    await guest.goto(invitation);
    await expectText(guest, '#entry-error', '已使用、过期或被撤销');
    await guest.goto(stableEntry);
    await expectText(guest, '#entry-status', '此浏览器尚未配对');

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
