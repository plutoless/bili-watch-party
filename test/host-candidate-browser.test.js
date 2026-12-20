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

test('host candidate keeps the public split HTTPS homepage and Room handoff in desktop WebKit',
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
    fixture = await startSplitFixture(directory, releaseSha);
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
    const indexPage = await browser.newPage(options);
    await indexPage.emulateMedia({ reducedMotion: 'reduce' });
    await indexPage.addInitScript(() => {
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        return type.includes('webgl') ? null : getContext.call(this, type, ...args);
      };
    });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));

    const homeResponse = await page.goto(webOrigin);
    assert.equal(homeResponse.headers()['content-security-policy'], "frame-ancestors 'none'");
    assert.equal(await page.locator('meta[name="watch-release"]').getAttribute('content'), releaseSha);
    assert.equal(await page.locator('meta[name="watch-api-origin"]').getAttribute('content'), apiOrigin);
    const policy = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
    assert.match(policy, /^default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self';/);
    assert.ok(policy.includes('connect-src ' + apiOrigin));
    const connections = policy.split('; ').find(rule => rule.startsWith('connect-src ')).split(' ');
    assert.deepEqual(connections.filter(source => source.includes(':*')).sort(), [
      'wss://*.edge.agora.io:*', 'wss://*.edge.rtesvc.com:*',
      'wss://*.edge.rtnsvc.com:*', 'wss://*.edge.sd-rtn.com:*',
    ]);
    assert.ok(!connections.some(source => ['*', 'ws:', 'wss:'].includes(source)));
    assert.equal(await page.evaluate(() => fetch('/style.css').then(() => false, () => true)), true);
    await page.locator('script[type="module"][src^="/assets/"]').waitFor({ state: 'attached' });
    await indexPage.goto(webOrigin + '/index.html');
    await indexPage.waitForFunction(() => document.querySelector('.companions img')?.naturalWidth > 0);
    assert.equal(await indexPage.evaluate(() => document.getAnimations().length), 0);
    assert.ok(await indexPage.getByRole('heading').evaluate(async heading => {
      const font = getComputedStyle(heading);
      const faces = await document.fonts.load(font.fontSize + ' ' + font.fontFamily, heading.textContent);
      return faces.some(face => face.status === 'loaded');
    }), 'the rounded Chinese heading font loads under the production policy');
    await indexPage.keyboard.press('Tab');
    assert.ok(await indexPage.getByLabel('粘贴 B 站视频链接').evaluate(el => el === document.activeElement && el.matches(':focus-visible')));
    for (const participant of [page, indexPage]) {
      await participant.getByLabel('粘贴 B 站视频链接').fill(source);
      if (participant === indexPage) await participant.keyboard.press('Enter');
      else await participant.getByRole('button', { name: '新建观影' }).click();
      await participant.locator('#room-role').filter({ hasText: '房主' }).waitFor();
      await participant.locator('#status[data-status="failed"]').waitFor();
      assert.equal(await participant.evaluate(() => sessionStorage.getItem('watch-party-create')), null);
      assert.equal((await participant.context().cookies()).length, 0);
    }
    assert.ok(new URL(page.url()).pathname !== new URL(indexPage.url()).pathname);
    await page.goBack();
    await page.getByLabel('粘贴 B 站视频链接').waitFor();
    assert.equal(await page.locator('#source').inputValue(), '');
    assert.deepEqual(errors, []);
    t.diagnostic('Desktop WebKit ' + browser.version() + ', two independent contexts on loopback HTTPS origins');
  });
