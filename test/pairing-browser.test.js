import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { webkit } from 'playwright';
import { ImportError } from '../src/importer.js';
import { startServer } from '../src/server.js';

const password = 'synthetic-pairing-password';
const source = 'https://www.bilibili.com/video/BV1TDyazeEuY?p=2';
const waitForStatus = (page, status) => page.locator('#status[data-status="' + status + '"]').waitFor();
const visibleText = (page, id, text) =>
  page.waitForFunction(({ id, text }) => document.getElementById(id).textContent.includes(text), { id, text });

test('host, paired guest and unpaired desktop WebKit sessions exercise the import flow', { timeout: 45_000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'watch-party-webkit-pairing-'));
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
    dataDir, password, port: 0,
    async importVideo({ output, update }) {
      update({ title: 'Synthetic film', partTitle: 'Part two' });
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
  const origin = app.localOrigin;
  const guestEntry = origin + '/pair';
  await host.goto(origin);
  await host.locator('#password').fill(password);
  await host.locator('#login-form button').click();
  await host.locator('#open-pairing').click();
  await host.locator('#invite-pairing').click();
  const link = host.locator('#pairing-url');
  await link.waitFor();
  const invitation = await link.inputValue();
  await guest.goto(invitation);
  await visibleText(guest, 'entry-status', '等待房主批准');
  const secondGuestTab = await guest.context().newPage();
  await secondGuestTab.goto(invitation);
  await visibleText(secondGuestTab, 'entry-error', '已使用');
  await secondGuestTab.close();
  await host.locator('#approve-pairing').click();
  await visibleText(guest, 'entry-status', '等待房主新建观影');
  await visibleText(host, 'pairing-status', '已配对');
  assert.equal(await link.inputValue(), guestEntry);
  await host.getByRole('button', { name: '关闭搭档管理' }).click();

  await host.evaluate(url => {
    sessionStorage.setItem('watch-party-create', JSON.stringify({ url, requestId: 'invalid' }));
  }, source);
  await host.reload();
  const createRoute = origin + '/api/paired-rooms';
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
  const firstUrl = origin + '/rooms/' + firstRoom.id;
  await Promise.all([host.waitForURL(firstUrl), guest.waitForURL(firstUrl)]);
  await Promise.all([waitForStatus(host, 'downloading'), waitForStatus(guest, 'downloading')]);
  await visibleText(host, 'title', 'Synthetic film');
  await visibleText(guest, 'title', 'Synthetic film');
  await Promise.all([visibleText(host, 'presence-status', '访客在线'), visibleText(guest, 'presence-status', '房主在线')]);

  await stranger.goto(firstUrl);
  await waitForStatus(stranger, 'unauthorized');
  assert.equal(await stranger.locator('#title').textContent(), '观影房间');
  await guest.evaluate(() => {
    sessionStorage.setItem('watch-party-seat:' + location.pathname, JSON.stringify({ tabId: 'invalid', generation: '1' }));
  });
  await Promise.all([host.reload(), guest.reload()]);
  assert.equal(host.url(), firstUrl);
  assert.equal(guest.url(), firstUrl);
  await Promise.all([visibleText(host, 'presence-status', '访客在线'), visibleText(guest, 'presence-status', '房主在线')]);

  firstImport.resolve();
  await waitForStatus(host, 'failed');
  await visibleText(host, 'room-error', '重试');
  await host.locator('#retry').click();
  await Promise.all([waitForStatus(host, 'ready'), waitForStatus(guest, 'ready')]);
  assert.equal(host.url(), firstUrl);
  assert.equal(imports, 2);

  await host.goto(origin);
  await host.locator('#source').fill(source);
  await host.locator('#source-form button').click();
  await host.waitForURL(/\/rooms\/[a-f0-9-]+$/);
  const latest = host.url();
  assert.notEqual(latest, firstUrl);
  assert.equal(guest.url(), firstUrl);
  await waitForStatus(guest, 'ready');
  const entry = await guest.context().newPage();
  await entry.goto(guestEntry);
  await entry.waitForURL(latest);
  await waitForStatus(entry, 'ready');

  await host.goto(origin);
  await host.locator('#open-pairing').click();
  await host.locator('#revoke-pairing').click();
  await Promise.all([waitForStatus(guest, 'unauthorized'), waitForStatus(entry, 'unauthorized')]);

  await host.locator('#invite-pairing').click();
  await link.waitFor();
  await stranger.goto(await link.inputValue());
  await visibleText(stranger, 'entry-status', '等待房主批准');
  await host.locator('#approve-pairing').click();
  await visibleText(stranger, 'entry-status', '等待房主新建观影');
  await stranger.goto(latest);
  await waitForStatus(stranger, 'unauthorized');
  await stranger.goto(firstUrl);
  await waitForStatus(stranger, 'unauthorized');
});
