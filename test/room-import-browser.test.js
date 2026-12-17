import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { webkit } from 'playwright';
import { ImportError } from '../src/importer.js';
import { startServer } from '../src/server.js';

const source = 'https://www.bilibili.com/video/BV1TDyazeEuY?p=2';
const waitForStatus = (page, status) => page.locator('#status[data-status="' + status + '"]').waitFor();
const visibleText = (page, id, text) =>
  page.waitForFunction(({ id, text }) => document.getElementById(id)?.textContent.includes(text), { id, text });

test('management, viewing and bare-link desktop WebKit sessions exercise the import flow', { timeout: 45_000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'watch-party-webkit-rooms-'));
  const firstImport = Promise.withResolvers();
  let imports = 0;
  let app;
  let browser;
  t.after(async () => {
    firstImport.resolve();
    try {
      await browser?.close();
      await app?.close();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
  app = await startServer({
    dataDir, port: 0,
    async importVideo({ output, update }) {
      update({ title: 'Synthetic film · ' + '从山间观测站寄来的星空手记'.repeat(5), partTitle: 'Part two',
        coverUrl: 'https://i0.hdslb.com/bfs/archive/' + (imports === 0 ? 'abcd' : 'efab') + '.jpg' });
      if (++imports === 1) {
        await firstImport.promise;
        throw new ImportError('network');
      }
      await writeFile(output, 'Synthetic protected source');
      return 24;
    },
  });
  browser = await webkit.launch();
  const [host, guest, stranger] = await Promise.all(
    Array.from({ length: 3 }, async () => (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage()),
  );
  const staleCover = Promise.withResolvers();
  t.after(staleCover.resolve);
  for (const page of [host, guest]) await page.route('https://i0.hdslb.com/**', async route => {
    assert.equal(route.request().headers().referer, undefined);
    assert.equal(route.request().headers().authorization, undefined);
    if (route.request().url().endsWith('/efab.jpg')) {
      return route.fulfill({ contentType: 'image/png', body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64') });
    }
    if (page === host) await staleCover.promise;
    await route.abort().catch(() => {});
  });
  const origin = app.localOrigin;
  await host.goto(origin);
  await host.evaluate(url => {
    sessionStorage.setItem('watch-party-create', JSON.stringify({ url, requestId: 'invalid' }));
  }, source);
  await host.reload();
  const createRoute = origin + '/api/rooms';
  let rollbackDraft;
  await host.route(createRoute, async route => {
    rollbackDraft = route.request().postDataJSON();
    await route.fulfill({ status: 404, json: { error: { message: '找不到这个页面。' } } });
  }, { times: 1 });
  await host.locator('#source-form button').click();
  await visibleText(host, 'source-error', '请在服务恢复后重试');
  assert.equal(host.url(), origin + '/');
  assert.equal(imports, 0);
  assert.equal(rollbackDraft.url, source);
  assert.match(rollbackDraft.requestId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  await host.reload();
  assert.equal(await host.locator('#source').inputValue(), source);

  let firstRoom;
  let submittedDraft;
  await host.route(createRoute, async route => {
    submittedDraft = route.request().postDataJSON();
    const response = await route.fetch();
    firstRoom = await response.json();
    await route.abort('failed');
  }, { times: 1 });
  await host.locator('#source-form button').click();
  await visibleText(host, 'source-error', '暂时无法连接服务');
  assert.deepEqual(submittedDraft, rollbackDraft);
  await host.reload();
  assert.equal(await host.locator('#source').inputValue(), source);
  await host.locator('#source-form button').click();
  await host.locator('#room-role').filter({ hasText: '房主' }).waitFor();
  const firstUrl = host.url();
  assert.ok(firstUrl === origin + firstRoom.managementLink);
  await guest.setViewportSize({ width: 320, height: 640 });
  await guest.goto(origin + firstRoom.viewingLink);
  await Promise.all([waitForStatus(host, 'downloading'), waitForStatus(guest, 'downloading')]);
  await visibleText(host, 'title', 'Synthetic film');
  await visibleText(guest, 'title', 'Synthetic film');
  const overflow = await guest.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  assert.equal(overflow, false, 'long film title fits the 320px viewport');
  await Promise.all([visibleText(host, 'presence-status', '访客在线'), visibleText(guest, 'presence-status', '房主在线')]);

  await guest.waitForFunction(() => {
    const image = document.querySelector('.cover img');
    return image?.complete && image.naturalWidth === 0;
  });
  assert.equal(await guest.locator('.cover img.loaded').count(), 0);
  await stranger.goto(origin + '/rooms/' + firstRoom.id);
  await waitForStatus(stranger, 'unauthorized');
  assert.equal(await stranger.locator('#title').textContent(), '观影房间');
  firstImport.resolve();
  await waitForStatus(host, 'failed');
  await visibleText(host, 'room-error', '重试');
  await host.locator('#retry').click();
  await Promise.all([waitForStatus(host, 'ready'), waitForStatus(guest, 'ready')]);
  staleCover.resolve();
  for (const page of [host, guest]) {
    const image = page.locator('.cover img.loaded');
    await image.waitFor();
    assert.equal(await image.evaluate(el => el.naturalWidth), 1);
    assert.ok((await image.getAttribute('src')).endsWith('/efab.jpg'));
  }
  assert.ok(host.url() === firstUrl);
  assert.equal(imports, 2);
});
