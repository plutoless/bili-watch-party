import { issueEnrollment } from './host-enrollment-fixture.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { webkit } from 'playwright';
import { ImportError } from '../src/importer.js';
import { startServer } from '../src/server.js';
import { startSplitFixture } from './split-browser-fixture.js';

const source = 'https://www.bilibili.com/video/BV1TDyazeEuY?p=2';
const releaseSha = execFileSync('git', ['rev-parse', 'HEAD'], {
  cwd: new URL('../', import.meta.url), encoding: 'utf8',
}).trim();

const session = (page, api, method) => page.waitForResponse(response =>
  response.url() === api + '/api/session' && response.request().method() === method);

async function layout(page, selectors) {
  return page.locator(selectors).evaluateAll(elements => elements.map(element => {
    const { x, y, width, height } = element.getBoundingClientRect();
    const { color, backgroundColor, borderRadius, fontSize, fontWeight } = getComputedStyle(element);
    return { x, y, width, height, color, backgroundColor, borderRadius, fontSize, fontWeight };
  }));
}

test('host candidate keeps the split HTTPS sign-in, homepage and Room handoff in desktop WebKit',
  { timeout: 45_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'watch-party-host-candidate-'));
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
      dataDir: join(directory, 'data'), port: 0,
      webOrigin, publicOrigin: apiOrigin, releaseSha,
      async importVideo() { throw new ImportError('network'); },
    });
    fixture.bind(app);
    browser = await webkit.launch();
    const options = { ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } };
    const page = await browser.newPage(options);
    const legacy = await browser.newPage(options);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));

    const previousPage = webOrigin + '/pair';
    const guestEntry = page.getByRole("heading", { name: "搭档入口" });
    await page.goto(previousPage);
    await guestEntry.waitFor();
    const homeResponse = await page.goto(webOrigin);
    assert.equal(homeResponse.headers()['content-security-policy'], "frame-ancestors 'none'");
    assert.equal(await page.locator('meta[name="watch-release"]').getAttribute('content'), releaseSha);
    assert.equal(await page.locator('meta[name="watch-api-origin"]').getAttribute('content'), apiOrigin);
    const policy = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
    assert.match(policy, /^default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self';/);
    assert.ok(policy.includes('connect-src ' + apiOrigin));
    assert.equal(await page.evaluate(() => fetch('/style.css').then(() => false, () => true)), true);
    await page.locator('script[type="module"][src^="/assets/"]').waitFor({ state: 'attached' });
    await page.getByRole('heading', { name: '授权此浏览器' }).waitFor();
    await legacy.goto(webOrigin + '/index.html');
    await legacy.getByRole('heading', { name: '授权此浏览器' }).waitFor();
    const loginLayout = '#site-header, #signin, #signin h1, #signin p';
    assert.deepEqual(await layout(page, loginLayout), await layout(legacy, loginLayout));

    const enroll = (target, url, token = issueEnrollment(join(directory, 'data'))) =>
      target.evaluate(link => location.replace(link), url + '#host-enrollment=' + token);
    const [badLogin] = await Promise.all([
      session(page, apiOrigin, 'POST'), enroll(page, webOrigin + '/', 'invalid'),
    ]);
    assert.equal(badLogin.status(), 401);
    await page.waitForURL(webOrigin + '/');
    assert.equal((await page.context().cookies(apiOrigin)).length, 0);
    const [goodLogin] = await Promise.all([
      session(page, apiOrigin, 'POST'), enroll(page, webOrigin + '/'),
    ]);
    assert.equal(goodLogin.status(), 204);
    const sessionHeaders = goodLogin.headers();
    assert.equal(sessionHeaders['access-control-allow-origin'], webOrigin);
    assert.equal(sessionHeaders['access-control-allow-credentials'], 'true');
    const [cookie] = await page.context().cookies(apiOrigin);
    assert.deepEqual([cookie.httpOnly, cookie.secure, cookie.sameSite], [true, true, 'Strict']);
    await page.getByRole('heading', { name: '新建观影' }).waitFor();
    const [restoredSession] = await Promise.all([session(page, apiOrigin, 'GET'), page.reload()]);
    assert.equal(restoredSession.status(), 204);
    await page.getByRole('heading', { name: '新建观影' }).waitFor();
    await enroll(legacy, webOrigin + '/index.html');
    await legacy.getByRole('heading', { name: '新建观影' }).waitFor();
    const homeLayout = '.viewing-home, .viewing-home .viewing-banner, #open-pairing, .viewing-home h1, #source, #source-form button';
    assert.deepEqual(await layout(page, homeLayout), await layout(legacy, homeLayout));

    const foreign = await page.request.post(apiOrigin + '/api/session', {
      headers: { Origin: 'https://other.example.org' }, data: { enrollment: 'invalid' },
    });
    assert.equal(foreign.status(), 403);
    assert.equal(foreign.headers()['access-control-allow-origin'], undefined);

    const sourceInput = page.getByLabel('粘贴 B 站视频链接');
    const create = page.getByRole('button', { name: '新建观影' });
    const pairingButton = page.getByRole('button', { name: '房主 · 搭档管理' });
    const pairing = page.getByRole('dialog', { name: '搭档管理' });
    const historyLength = () => page.evaluate(() => history.length);
    const homeHistoryLength = await historyLength();
    async function openPairing() {
      await pairingButton.press('Enter');
      await pairing.getByText('还没有配对的搭档。').waitFor();
      assert.equal(await historyLength(), homeHistoryLength);
    }
    await sourceInput.fill(source);
    for (const close of [
      () => page.keyboard.press('Escape'),
      () => pairing.getByRole('button', { name: '关闭搭档管理' }).click(),
    ]) {
      await openPairing();
      await close();
      await page.waitForURL(webOrigin + '/');
      await sourceInput.waitFor();
      assert.equal(await historyLength(), homeHistoryLength);
      assert.equal(await sourceInput.inputValue(), source);
      assert.equal(await pairingButton.evaluate(button => button === document.activeElement), true);
    }
    await openPairing();
    await legacy.locator('#open-pairing').press('Enter');
    await legacy.locator('#pairing-status').getByText('还没有配对的搭档。').waitFor();
    const pairingLayout = '#pairing-tools, #pairing-tools h2, #pairing-status, #invite-pairing, #pairing-tools form button';
    assert.deepEqual(await layout(page, pairingLayout), await layout(legacy, pairingLayout));
    await page.keyboard.press('Escape');
    await page.goBack();
    assert.equal(page.url(), previousPage);
    await guestEntry.waitFor();
    await page.goForward();
    await sourceInput.fill(source);
    await openPairing();
    await page.goBack();
    assert.equal(page.url(), previousPage);
    await guestEntry.waitFor();
    await page.goto(webOrigin);
    await sourceInput.waitFor();
    assert.equal(await sourceInput.inputValue(), source);

    const creationUrl = apiOrigin + '/api/paired-rooms';
    const creationResponse = () => page.waitForResponse(response =>
      response.url() === creationUrl && response.request().method() === 'POST');
    await page.context().clearCookies();
    const [expired] = await Promise.all([creationResponse(), create.click()]);
    assert.equal(expired.status(), 401);
    await enroll(page, webOrigin + '/');
    await sourceInput.waitFor();
    assert.equal(await sourceInput.inputValue(), source);
    const committed = Promise.withResolvers();
    const deliver = Promise.withResolvers();
    await page.route(creationUrl, async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const headers = await route.request().allHeaders();
      const response = await route.fetch({ headers }).catch(error => {
        committed.reject(error);
        throw error;
      });
      committed.resolve(response.status());
      await deliver.promise;
      await route.fulfill({ response });
    });
    const [creation] = await Promise.all([creationResponse(), create.click(), (async () => {
      try {
        assert.equal(await committed.promise, 201);
        await pairingButton.press('Enter');
        assert.equal(await pairingButton.isDisabled(), true);
        assert.equal(page.url(), webOrigin + '/');
      } finally {
        deliver.resolve();
      }
    })()]);
    assert.equal(creation.status(), 201);
    const draft = creation.request().postDataJSON();
    assert.equal(draft.url, source);
    assert.match(draft.requestId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    assert.equal(draft.requestId, expired.request().postDataJSON().requestId);
    const { id } = await creation.json();
    await page.waitForURL(webOrigin + '/rooms/' + id);
    await page.locator('.room-presentation #room-role').filter({ hasText: '房主' }).waitFor();
    await page.locator('.room-presentation #status[data-status="failed"]').waitFor();
    assert.equal(await page.locator('meta[name="watch-release"]').getAttribute('content'), releaseSha);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('watch-party-create')), null);
    await page.context().clearCookies({ name: 'watch_party_host' });
    await page.reload();
    await page.locator('.room-presentation #room-role').filter({ hasText: '房主' }).waitFor();
    assert.ok((await page.context().cookies(apiOrigin)).some(cookie => cookie.name === 'watch_party_host'));
    await page.unroute(creationUrl);
    await page.goBack();
    assert.equal(page.url(), webOrigin + '/');
    await pairingButton.waitFor();
    await page.waitForFunction(() => !document.getElementById('open-pairing')?.disabled);
    assert.equal(await sourceInput.inputValue(), '');
    assert.deepEqual(errors, []);
    t.diagnostic('Desktop WebKit ' + browser.version() + ', 1280×800, two loopback HTTPS origins');
  });
