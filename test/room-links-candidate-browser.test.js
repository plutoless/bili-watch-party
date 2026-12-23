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

test('the split HTTPS frontend shares and transfers Room roles in independent desktop WebKit sessions',
  { timeout: 45_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'watch-party-pairing-candidate-'));
    let fixture;
    let app;
    let browser, reportStage;
    const finish = Promise.withResolvers();
    t.after(async () => {
      finish.resolve();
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
      dataDir: join(directory, 'data'), port: 0, webOrigin, publicOrigin: apiOrigin,
      importVideo: Object.assign(async ({ output, update }) => {
        reportStage = update;
        update({ title: 'Synthetic film ' + 'BehindTheScenes'.repeat(6) });
        await finish.promise;
        await writeFile(output, 'Synthetic protected media');
        return 24;
      }, { inspectDimensions: async () => ({ width: 1280, height: 720 }) }),
    });
    fixture.bind(app);
    browser = await webkit.launch();
    const options = { ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } };
    const host = await (await browser.newContext(options)).newPage();
    const guest = await (await browser.newContext(options)).newPage();
    for (const [page, state] of [[host, 'prompt'], [guest, 'granted']]) {
      await page.addInitScript(state => {
        window.captureRequests = 0;
        Object.defineProperty(navigator, 'permissions', { value: { query: async () => ({ state }) } });
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { writable: true, value: async () => {
          window.captureRequests++;
          throw Error('Unexpected capture');
        } });
      }, state);
    }
    await host.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async value => { if (window.denyClipboard) throw new Error(); window.copied = value; } },
    }));
    await host.setViewportSize({ width: 390, height: 844 });
    await host.goto(webOrigin);
    await host.getByLabel('粘贴 B 站视频链接').fill(source);
    await host.getByRole('button', { name: '新建观影' }).click();
    const copy = async label => {
      await host.getByRole('button', { name: label }).click();
      await host.getByRole('button', { name: label === '邀请搭档' ? '复制观看链接' : '复制管理链接' }).click();
      const link = await host.evaluate(() => window.copied);
      await host.getByRole('button', { name: '回到房间' }).click();
      return link;
    };
    const leave = page => page.getByRole('button', { name: '离开房间', exact: true });
    async function checkLeave(page) {
      const exit = await leave(page).boundingBox();
      const avatar = await page.locator('#room-role').boundingBox();
      assert.ok(exit.width >= 44 && exit.height >= 44 && exit.x + exit.width <= avatar.x);
      await leave(page).click();
      const dialog = page.getByRole('dialog', { name: '要离开房间吗？' });
      assert.equal(await dialog.getByRole('link', { name: '仅离开房间' }).getAttribute('href'), '/');
      assert.equal(await dialog.getByRole('button', { name: '结束房间' }).count(), 0);
      await dialog.getByRole('button', { name: '取消' }).click();
      await dialog.waitFor({ state: 'hidden' });
    }
    await host.locator('#room-role').filter({ hasText: '房主' }).waitFor();
    assert.equal(await leave(host).count(), 1);
    const roomTools = await Promise.all(['邀请搭档', '保存管理链接', '离开房间'].map(name =>
      host.getByRole('button', { name, exact: true }).boundingBox()));
    for (const [index, tool] of roomTools.entries()) {
      assert.equal(tool.y, roomTools[0].y);
      assert.equal(tool.width, 44);
      if (index) assert.ok(tool.x >= roomTools[index - 1].x + 44);
    }
    await checkLeave(host);
    const manager = await copy('保存管理链接');
    const viewer = await copy('邀请搭档');
    const soloGame = host.getByRole('button', { name: '展开接爆米花' });
    await soloGame.waitFor();
    if (process.env.ROOM_SNAPSHOTS) await host.screenshot({ path: join(process.env.ROOM_SNAPSHOTS, 'night-host.png') });
    await soloGame.click();
    await host.setViewportSize(options.viewport);
    assert.ok(manager === host.url());
    assert.ok(manager !== viewer);
    await host.evaluate(() => { window.denyClipboard = true; });
    await host.getByRole('button', { name: '邀请搭档' }).click();
    const ticket = host.getByRole('dialog', { name: '一起看这部？' });
    const title = ticket.getByRole('button', { name: /查看完整片名/ });
    await title.click();
    await host.keyboard.press('ArrowLeft');
    await host.keyboard.press('Escape');
    await host.getByRole('dialog', { name: '完整片名' }).waitFor({ state: 'hidden' });
    assert.equal(await title.evaluate(element => element === document.activeElement, undefined, { timeout: 2000 }), true);
    await host.getByRole('button', { name: '复制观看链接' }).click();
    const manual = host.getByRole('textbox', { name: '观看链接' });
    assert.ok(await manual.inputValue() === viewer, 'manual share contains only the Viewing link');
    await host.getByRole('button', { name: '选中观看链接' }).click();
    assert.ok(await manual.evaluate(el => el.selectionEnd - el.selectionStart === el.value.length));
    await host.getByRole('button', { name: '回到房间' }).click();
    const composer = page => page.getByRole('textbox', { name: '房间消息' });
    await composer(host).fill('一起看 🍿');
    await composer(host).press('ArrowRight');
    await composer(host).dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    assert.equal(await composer(host).inputValue(), '一起看 🍿');
    await composer(host).press('Enter');
    await host.getByText('一起看 🍿', { exact: true }).waitFor();
    await host.locator('.brand').focus();
    await guest.setViewportSize({ width: 390, height: 844 });
    await guest.goto(viewer);
    await guest.getByText('一起看 🍿', { exact: true }).waitFor();
    await composer(guest).fill('到了 🎬');
    await composer(guest).press('Enter');
    await host.getByText('到了 🎬', { exact: true }).waitFor();
    await guest.locator('#room-role').filter({ hasText: '搭档' }).waitFor();
    assert.equal(await guest.getByRole('button', { name: '保存管理链接' }).count(), 0);
    await checkLeave(guest);
    const bothSee = text => Promise.all([host, guest].map(page => page.getByText(text, { exact: true }).waitFor()));
    await bothSee('正在下载');
    reportStage({ status: 'downloading', readDownload: () => ({
      kind: 'movie', receivedBytes: 84840000, totalBytes: 202000000, bytesPerSecond: 2350000,
    }) });
    await bothSee('42%');
    const game = page => page.getByRole('region', { name: '双猫接爆米花' });
    assert.equal(await game(host).count(), 1);
    const expand = guest.getByRole('button', { name: '展开接爆米花' });
    assert.equal(await expand.count(), 1, 'portrait starts with the game collapsed');
    await host.getByText('点左或右，接爆米花').waitFor();
    await host.getByRole('button', { name: '向左接' }).click();
    await expand.filter({ hasText: '搭档正在玩' }).waitFor();
    assert.equal(await game(guest).count(), 0);
    if (process.env.ROOM_SNAPSHOTS) await guest.screenshot({ path: join(process.env.ROOM_SNAPSHOTS, 'night-import.png') });
    await expand.click();
    await host.getByRole('button', { name: '观看链接', exact: true }).waitFor();
    await game(guest).getByText('搭档正在玩，点左或右加入').waitFor();
    await guest.getByRole('button', { name: '向右接' }).click();
    await host.keyboard.press('ArrowRight');
    await game(guest).getByText('两人一起接').waitFor();
    await game(guest).getByRole('button', { name: '收起' }).click();
    await expand.filter({ hasText: '搭档正在玩' }).waitFor();
    assert.equal(await game(host).isVisible(), true);
    await expand.click();
    await game(host).getByRole('button', { name: '收起' }).click();
    assert.equal(await game(guest).isVisible(), true);
    await host.getByRole('button', { name: '展开接爆米花' }).click();
    await game(host).getByText('两人一起接').waitFor();
    assert.ok(host.url() === manager && guest.url() === viewer);
    for (const page of [host, guest]) {
      assert.equal(await page.getByText('待确认', { exact: true }).count(), 2);
    }
    await guest.setViewportSize({ width: 1280, height: 800 });
    await bothSee('2.35 MB/s');
    await bothSee('84.8 MB / 202 MB');
    for (const page of [host, guest]) {
      assert.equal(await page.getByRole('progressbar', { name: '服务器下载进度' }).evaluate(el => el.position), 0.42);
    }
    reportStage({ status: 'downloading', readDownload: () => ({
      kind: 'audio', receivedBytes: 640000, bytesPerSecond: 0,
    }) });
    await bothSee('已下载 640 KB');
    await bothSee('0 B/s');
    for (const page of [host, guest]) {
      assert.equal(await page.getByRole('progressbar', { name: '服务器下载进度' }).evaluate(el => el.position), -1);
    }
    reportStage({ status: 'preparing' });
    await bothSee('正在处理视频');
    for (const page of [host, guest]) assert.equal(await page.getByText('0 B/s').count(), 0);
    reportStage({ status: 'preparing', processingPercent: 42 });
    await bothSee('正在处理视频 · 42%');
    finish.resolve();
    await bothSee('视频已就绪');
    for (const page of [host, guest]) assert.equal(await game(page).count(), 0);
    await bothSee('1280 × 720');
    for (const [owner, link, role] of [[host, manager, '房主'], [guest, viewer, '搭档']]) {
      assert.equal(await owner.evaluate(() => window.captureRequests), 0);
      await composer(owner).fill('草稿');
      const second = await owner.context().newPage();
      await second.goto(link);
      const transfer = second.getByRole('button', { name: '在这台设备继续' });
      await transfer.waitFor();
      assert.equal(await owner.locator('#room-role').innerText(), role);
      await transfer.click();
      await second.locator('#room-role').filter({ hasText: role }).waitFor();
      await second.getByText('1280 × 720', { exact: true }).waitFor();
      await second.getByText('一起看 🍿', { exact: true }).waitFor();
      assert.equal(await composer(second).inputValue(), '');
      await owner.locator('#status[data-status="superseded"]').waitFor();
      assert.equal(await composer(owner).count(), 0);
    }
    t.diagnostic('Desktop WebKit ' + browser.version() + ', copied links and confirmed both same-browser transfers');
  });
