import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { openingSourceIdentity } from '../src/opening-native.js';
import { startRtcProfile } from '../src/rtc-profile.js';

const stopped = /Unsupported or stopped RTC source profile/;
const sourceBytes = 'synthetic source in custody';
const profileId = 'a'.repeat(64);

async function profileWithHelper(t, end, { timeout, succeeds = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'rtc-profile-group-'));
  const mediaPath = join(root, 'source');
  const adapter = join(root, 'profile.mjs');
  const stop = join(root, 'stop');
  const receipt = join(root, 'receipt.json');
  await writeFile(mediaPath, sourceBytes);
  await writeFile(adapter, `
    import { spawn } from 'node:child_process';
    import { once } from 'node:events';
    import { writeFileSync } from 'node:fs';
    export async function prepareProfile({ input }) {
      const helper = spawn(process.execPath, ['-e', ${JSON.stringify(`
        const { existsSync, fstatSync, readFileSync } = require('node:fs');
        process.on('SIGTERM', () => {});
        const inode = fstatSync(4).ino;
        process.send({ pid: process.pid, inode, bytes: readFileSync(4, 'utf8') });
        setInterval(() => { if (existsSync(${JSON.stringify(stop)})) process.exit(0); }, 10);
        setTimeout(() => process.exit(2), 6000);
      `)}], { stdio: ['ignore', 'ignore', 'ignore', 'ipc', input.sourceFd] });
      const [opened] = await once(helper, 'message');
      writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(opened));
      ${end}
    }
  `);
  const controller = new AbortController();
  const signal = timeout ? AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]) : controller.signal;
  const job = startRtcProfile({
    input: { mediaPath, sourceIdentity: openingSourceIdentity(mediaPath), signal },
    artifacts: { 'profile.mjs': adapter },
  });
  const observed = succeeds ? job.result.then(id => assert.equal(id, profileId)) : assert.rejects(job.result, stopped);
  t.after(async () => {
    await writeFile(stop, '');
    controller.abort();
    await job.close();
    await rm(root, { recursive: true, force: true });
  });
  const deadline = AbortSignal.timeout(1500);
  let opened;
  while (!opened) {
    deadline.throwIfAborted();
    opened = await readFile(receipt, 'utf8').then(JSON.parse).catch(error => {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    });
    if (!opened) await delay(5, undefined, { signal: deadline });
  }
  assert.equal(opened.bytes, sourceBytes);
  assert.equal(String(opened.inode), openingSourceIdentity(mediaPath).split(':')[1]);
  return { job, observed, pid: opened.pid, stop, controller };
}

test('after profile failure the group leader escalates past a same-group descriptor holder', async t => {
  const { job, observed, pid } = await profileWithHelper(t, 'throw new Error("synthetic profile failure");');
  await observed;
  assert.equal(await job.close(), true);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('a lost group leader leaves custody unconfirmed while its helper survives', async t => {
  const { job, observed, pid, stop, controller } = await profileWithHelper(t, 'process.kill(process.pid, "SIGKILL");');
  await observed;
  controller.abort();
  assert.equal(await job.close(), false);
  assert.doesNotThrow(() => process.kill(pid, 0));
  await writeFile(stop, '');
  assert.equal(await job.close(), true);
});

test('profile timeout drains the group while the verifier and helper are still running', async t => {
  const { job, observed, pid } = await profileWithHelper(t, 'await new Promise(() => {});', { timeout: 1000 });
  await observed;
  assert.equal(await job.close(), true);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('successful qualification waits for group closure before returning its profile', async t => {
  const { job, observed, pid } = await profileWithHelper(t, `return '${profileId}';`, { succeeds: true });
  await observed;
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(await job.close(), true);
});
