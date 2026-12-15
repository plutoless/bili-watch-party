import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { devices, webkit } from 'playwright';
import { startSplitFixture } from './split-browser-fixture.js';

const unpaired = { state: 'unpaired' };
const inviteA = { state: 'invited', token: 'synthetic-a' };
let directory;
let fixture;
let browser;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'pairing-dialog-'));
  fixture = await startSplitFixture(directory);
  browser = await webkit.launch();
});

after(async () => {
  await browser?.close();
  await fixture?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

// Exercise the mounted dialog and its query cache with synthetic API responses.
async function openDialog(t, initial, pageOptions = {}) {
  const page = await browser.newPage({ ...pageOptions, ignoreHTTPSErrors: true });
  t.after(() => page.close());
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async text => { window.copiedLink = text; },
    } });
  });
  const api = fixture.apiOrigin + '/api/pairing';
  const server = {
    state: initial,
    invites: 0,
    read(route) { return route.fulfill({ json: server.state }); },
    invite(route) { return route.abort('failed'); },
  };
  await page.route(fixture.apiOrigin + '/api/session', route => route.fulfill({ status: 204 }));
  await page.route(api, async route => {
    if (route.request().method() === 'POST') {
      if (route.request().postDataJSON().action === 'revoke') return route.abort('failed');
      assert.deepEqual(route.request().postDataJSON(), { action: 'invite' });
      server.invites++;
      await server.invite(route);
    } else {
      await server.read(route);
    }
  });
  await page.goto(fixture.webOrigin + '/index.html?manage=pairing');
  const dialog = page.getByRole('dialog', { name: '搭档管理' });
  const invite = dialog.getByRole('button', { name: /配对邀请/ });
  await invite.waitFor();
  const poll = () => page.waitForResponse(res => res.url() === api && res.request().method() === 'GET');
  async function expectCopyableInvite(token) {
    await dialog.getByRole('button', { name: '复制邀请链接' }).click();
    assert.equal(await page.evaluate(() => window.copiedLink), fixture.webOrigin + '/pair#' + token);
    assert.equal(await dialog.getByRole('alert').textContent(), '');
  }
  return { page, server, dialog, invite, poll, expectCopyableInvite };
}

test('first invitation keeps feedback across empty polls until a copyable invitation arrives', async t => {
  const { server, dialog, invite, poll, expectCopyableInvite } = await openDialog(t, unpaired);
  await invite.click();
  await poll();
  await poll();
  assert.match(await dialog.getByRole('alert').innerText(), /尚未确认.*生成/);
  assert.equal(await invite.isEnabled(), true);
  assert.equal(await dialog.getByRole('button', { name: '复制邀请链接' }).count(), 0);
  assert.equal(server.invites, 1);

  server.state = inviteA;
  await expectCopyableInvite('synthetic-a');
  assert.equal(server.invites, 1);
});

test('replacement keeps the warning and withholds A until polls confirm B', async t => {
  const { server, dialog, invite, poll, expectCopyableInvite } = await openDialog(t, inviteA);
  await invite.click();
  await poll();
  await poll();
  assert.match(await dialog.getByRole('alert').innerText(), /尚未确认.*更换/);
  assert.equal(await dialog.getByRole('button', { name: /更换配对邀请/ }).isEnabled(), true);
  assert.equal(await dialog.getByRole('textbox').count(), 0);
  assert.equal(await dialog.getByRole('button', { name: '复制邀请链接' }).count(), 0);
  assert.equal(server.invites, 1);

  await dialog.getByRole('button', { name: '撤销邀请' }).click();
  await poll();
  await poll();
  assert.match(await dialog.getByRole('alert').innerText(), /尚未确认.*更换/);
  assert.equal(await dialog.getByRole('textbox').count(), 0);

  server.state = { state: 'invited', token: 'synthetic-b' };
  await expectCopyableInvite('synthetic-b');
  assert.equal(server.invites, 1);
});

test('pending approval and a paired entry supersede an unconfirmed invitation', async t => {
  const { server, dialog, invite } = await openDialog(t, unpaired);
  await invite.click();
  await dialog.getByRole('alert').filter({ hasText: '尚未确认' }).waitFor();

  server.state = { state: 'pending', requestId: '12345678-abcd-4000-8000-000000000001' };
  await dialog.getByRole('button', { name: '批准配对' }).waitFor();
  assert.equal(await dialog.getByText('12345678', { exact: true }).isVisible(), true);
  assert.equal(await dialog.getByRole('alert').textContent(), '');
  assert.equal(await dialog.getByRole('textbox').count(), 0);

  server.state = { state: 'paired' };
  await dialog.getByRole('button', { name: '复制固定入口' }).waitFor();
  assert.equal(await dialog.getByRole('textbox').inputValue(), fixture.webOrigin + '/pair');
  assert.equal(await dialog.getByRole('alert').textContent(), '');

  server.state = unpaired;
  await invite.waitFor();
  assert.equal(await dialog.getByRole('alert').textContent(), '');
});

test('a successful retry survives an older status read made while the dialog was closed', { timeout: 20_000 }, async t => {
  const { page, server, dialog, invite, expectCopyableInvite } = await openDialog(t, inviteA);
  await invite.click();
  await dialog.getByRole('alert').filter({ hasText: '尚未确认' }).waitFor();

  const retry = Promise.withResolvers();
  server.invite = retry.resolve;
  await invite.click();
  const retryRequest = await retry.promise;
  const stale = Promise.withResolvers();
  server.read = stale.resolve;
  await dialog.getByRole('button', { name: '关闭搭档管理' }).click();
  const staleRead = await stale.promise;

  await retryRequest.fulfill({ json: { state: 'invited', token: 'synthetic-b' } });
  const linkB = fixture.webOrigin + '/pair#synthetic-b';
  await page.waitForFunction(link => document.querySelector('#pairing-url').value === link, linkB);
  await staleRead.fulfill({ json: inviteA });
  await page.getByRole('button', { name: '房主 · 搭档管理' }).click();
  await expectCopyableInvite('synthetic-b');
  assert.equal(server.invites, 2);
});

async function assertMobileSheet(dialog, { width, height }) {
  const bounds = await dialog.boundingBox();
  assert.ok(bounds);
  assert.ok(Math.abs(bounds.x) <= 1 && Math.abs(bounds.width - width) <= 1, 'sheet fills the viewport width');
  assert.ok(bounds.y >= 0 && Math.abs(bounds.y + bounds.height - height) <= 1, 'sheet sits at the bottom');
  assert.ok(await dialog.evaluate(sheet => sheet.scrollWidth <= sheet.clientWidth &&
    document.documentElement.scrollWidth <= window.innerWidth), 'no horizontal overflow');
  for (const button of await dialog.getByRole('button').all()) {
    const box = await button.boundingBox();
    assert.ok(box && box.height >= 44, 'button is at least 44 CSS pixels tall');
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width + 1 &&
      box.y + box.height <= height + 1, 'button is inside the viewport');
  }
}

for (const [width, height] of [[320, 568], [360, 800], [390, 844]]) {
  test(`mobile invite replacement keeps retry and copy usable at ${width} × ${height}`, async t => {
    const viewport = { width, height };
    const { page, server, dialog, invite } = await openDialog(t, inviteA, {
      ...devices['iPhone 13'], viewport, screen: viewport, deviceScaleFactor: 2,
    });
    await invite.tap();
    const warning = dialog.getByRole('alert').filter({ hasText: '尚未确认' });
    await warning.waitFor();
    await assertMobileSheet(dialog, viewport);
    assert.ok(await warning.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const lines = [...range.getClientRects()].filter(rect => rect.width > 0);
      return new Set(lines.map(rect => rect.top)).size > 1 &&
        lines.every(rect => rect.left >= 0 && rect.right <= window.innerWidth + 1);
    }), 'the warning wraps within the viewport');
    assert.equal(await dialog.getByRole('button', { name: '复制邀请链接' }).count(), 0);

    const replacement = { state: 'invited', token: 'synthetic-' + '0123456789'.repeat(8) };
    server.invite = route => {
      server.state = replacement;
      return route.fulfill({ json: replacement });
    };
    await dialog.getByRole('button', { name: /重试.*更换/ }).tap();
    const copy = dialog.getByRole('button', { name: '复制邀请链接' });
    await copy.waitFor();
    await assertMobileSheet(dialog, viewport);
    await copy.tap();
    assert.equal(await page.evaluate(() => window.copiedLink), fixture.webOrigin + '/pair#' + replacement.token);
    assert.equal(await dialog.getByRole('alert').textContent(), '');
  });
}

for (const initial of [inviteA, { state: 'pending', requestId: 'aaaaaaaa-abcd-4000-8000-000000000002' }]) {
  test('a delayed replacement from ' + initial.state + ' preserves a newer pending request', { timeout: 20_000 }, async t => {
    const { page, server, dialog, invite } = await openDialog(t, initial);
    const response = Promise.withResolvers();
    server.invite = response.resolve;
    await invite.click();
    const request = await response.promise;
    server.state = { state: 'pending', requestId: '12345678-abcd-4000-8000-000000000001' };
    await dialog.getByRole('button', { name: '关闭搭档管理' }).click();
    await page.waitForFunction(() => document.querySelector('.request-code')?.textContent === '12345678');
    server.read = () => {}; // Hold the next refresh to inspect the state already received.
    await request.fulfill({ json: { state: 'invited', token: 'synthetic-b' } });
    await page.getByRole('button', { name: '房主 · 搭档管理' }).click();
    assert.equal(await dialog.getByRole('button', { name: '批准配对' }).isVisible(), true);
    assert.equal(await dialog.getByRole('textbox').count(), 0);
  });
}
