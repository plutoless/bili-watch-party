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

const password = 'synthetic-host-test-password';
const source = 'https://www.bilibili.com/video/BV1TDyazeEuY?p=2';
const releaseSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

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
      dataDir: join(directory, 'data'), port: 0, password,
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

    const homeResponse = await page.goto(webOrigin);
    assert.equal(homeResponse.headers()['content-security-policy'], "frame-ancestors 'none'");
    assert.equal(await page.locator('meta[name="watch-release"]').getAttribute('content'), releaseSha);
    assert.equal(await page.locator('meta[name="watch-api-origin"]').getAttribute('content'), apiOrigin);
    const policy = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
    assert.match(policy, /^default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self';/);
    assert.ok(policy.includes('connect-src ' + apiOrigin));
    assert.equal(await page.evaluate(() => fetch('/style.css').then(() => false, () => true)), true);
    await page.locator('script[type="module"][src^="/assets/"]').waitFor({ state: 'attached' });
    await page.getByRole('heading', { name: '房主登录' }).waitFor();
    await legacy.goto(webOrigin + '/index.html');
    await legacy.getByRole('heading', { name: '房主登录' }).waitFor();
    const loginLayout = '#site-header, #signin, #signin h1, #signin label, #password, #login-form button';
    assert.deepEqual(await layout(page, loginLayout), await layout(legacy, loginLayout));

    await page.getByLabel('房主密码').fill('wrong-synthetic-password');
    const [badLogin] = await Promise.all([
      session(page, apiOrigin, 'POST'), page.getByRole('button', { name: '登录' }).click(),
    ]);
    assert.equal(badLogin.status(), 401);
    await page.getByRole('alert').filter({ hasText: '房主密码不正确。' }).waitFor();
    assert.equal((await page.context().cookies(apiOrigin)).length, 0);

    await page.getByLabel('房主密码').fill(password);
    const [goodLogin] = await Promise.all([
      session(page, apiOrigin, 'POST'), page.getByRole('button', { name: '登录' }).click(),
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
    await legacy.getByLabel('房主密码').fill(password);
    await legacy.getByRole('button', { name: '登录' }).click();
    await legacy.getByRole('heading', { name: '新建观影' }).waitFor();
    const homeLayout = '.viewing-home, .viewing-home .viewing-banner, #open-pairing, .viewing-home h1, #source, #source-form button';
    assert.deepEqual(await layout(page, homeLayout), await layout(legacy, homeLayout));

    const foreign = await page.request.post(apiOrigin + '/api/session', {
      headers: { Origin: 'https://other.example.org' }, data: { password },
    });
    assert.equal(foreign.status(), 403);
    assert.equal(foreign.headers()['access-control-allow-origin'], undefined);

    const sourceInput = page.getByLabel('粘贴 B 站视频链接');
    const create = page.getByRole('button', { name: '新建观影' });
    const pairingButton = page.getByRole('button', { name: '房主 · 搭档管理' });
    await sourceInput.fill(source);
    await pairingButton.press('Enter');
    const pairing = page.getByRole('dialog', { name: '搭档管理' });
    await pairing.getByText('还没有配对的搭档。').waitFor();
    await page.keyboard.press('Escape');
    await page.waitForURL(webOrigin + '/');
    await sourceInput.waitFor();
    assert.equal(await sourceInput.inputValue(), source);
    assert.equal(await pairingButton.evaluate(button => button === document.activeElement), true);

    const creationResponse = () => page.waitForResponse(response =>
      response.url() === apiOrigin + '/api/paired-rooms' && response.request().method() === 'POST');
    await page.context().clearCookies();
    const [expired] = await Promise.all([creationResponse(), create.click()]);
    assert.equal(expired.status(), 401);
    await page.getByLabel('房主密码').fill(password);
    await page.getByRole('button', { name: '登录' }).click();
    await sourceInput.waitFor();
    assert.equal(await sourceInput.inputValue(), source);
    const [creation] = await Promise.all([
      creationResponse(), create.click(),
    ]);
    assert.equal(creation.status(), 201);
    const draft = creation.request().postDataJSON();
    assert.equal(draft.url, source);
    assert.match(draft.requestId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    assert.equal(draft.requestId, expired.request().postDataJSON().requestId);
    const { id } = await creation.json();
    await page.waitForURL(webOrigin + '/rooms/' + id);
    await page.locator('#room').waitFor();
    assert.equal(await page.locator('meta[name="watch-release"]').getAttribute('content'), releaseSha);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('watch-party-create')), null);
    assert.deepEqual(errors, []);
    t.diagnostic('Desktop WebKit ' + browser.version() + ', 1280×800, two loopback HTTPS origins');
  });
