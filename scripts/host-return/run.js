// Throwaway #194 launcher. One isolated Room and two WebKit processes per invocation.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer } from '../../src/server.js';
import { createRtcMedia } from '../../src/rtc-media.js';
import { createHostTrial } from './exchange.js';
import { trialStore } from './trial-store.js';

const [source, destination, signer, scenario] = process.argv.slice(2);
if (!source || !destination || !signer) throw Error('Expected input, private output directory and trusted signer');
const controls = scenario === 'controls';
if (scenario && !controls) throw Error('Unknown case');
process.umask(0o077);
const remote = /^https?:/.test(source);
if (remote && controls) throw Error('Controls require the original trimmed fixture');
// Stable loopback origin for the isolated bucket's CORS allowlist.
const port = remote ? 38445 : 0;
const privateStore = remote ? trialStore(process.env) : undefined;
for (const key of Object.keys(process.env)) {
  if (/^(TRIAL_S3_|PRIVATE_SOURCE_S3_|AWS_)/.test(key)) delete process.env[key];
}
const signEnv = { ...process.env };
for (const name of Object.keys(process.env)) {
  if (/^STILLFAIL_|PASSWORD|CERTIFICATE|SECRET|TOKEN/.test(name)) delete process.env[name];
}
const { webkit } = await import('playwright');
const identity = { channel: 'bwp-trial-' + randomBytes(16).toString('hex'), uid: randomInt(10000, 1000000000) };
function sign() {
  const proc = spawnSync(resolve(signer), [], {
    input: JSON.stringify(identity), env: signEnv, encoding: 'utf8', timeout: 12000,
  });
  if (proc.status !== 0) throw Error('Signing unavailable');
  const result = JSON.parse(proc.stdout);
  if (result.grant.channel !== identity.channel || result.grant.uid !== identity.uid ||
      result.expiresAt < Date.now() + 140000) throw Error('Invalid session');
  return result;
}

const dir = import.meta.dirname;
const assets = join(dir, '../../dist-local/assets');
const sdk = (await readdir(assets)).find(file => /^room-rtc-.*\.js$/.test(file));
if (!sdk) throw Error('Build the local bundle first');
async function localFixture() {
  const data = await readFile(source);
  const duration = Number(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
    '-of', 'csv=p=0', resolve(source)], { encoding: 'utf8' }).stdout);
  if (!Number.isFinite(duration) || (controls ? duration < 106 || duration > 107 : duration < 108)) {
    throw Error('Insufficient input');
  }
  return {
    digest: Array.from(createHash('sha256').update(data).digest()).join(),
    async importVideo({ output, update }) {
      update({ title: 'Isolated host return' });
      await writeFile(output, data);
      return duration;
    },
  };
}
const { digest, importVideo } = remote ? {} : await localFixture();
await mkdir(destination, { mode: 0o700 });
const dataDir = await mkdtemp(join(tmpdir(), 'bwp-host-trial-'));
const pages = [], browsers = [];
const prefix = i => join(destination, 'seat-' + i);
let app, publisher;
async function browse(link, i) {
  const browser = await webkit.launch();
  browsers[i] = browser;
  const page = pages[i] = await browser.newPage({ viewport: { width: 1280, height: 850 } });
  await page.addInitScript({ path: join(dir, 'capture.js') });
  const origin = app.localOrigin;
  await page.route(origin + '/**', async route => {
    const { pathname } = new URL(route.request().url());
    if (/^\/record\/(capture\.mp4|pcm\.f32|details\.json)$/.test(pathname)) {
      await appendFile(prefix(i) + '-' + pathname.split('/').at(-1), route.request().postDataBuffer());
      return route.fulfill({ status: 200, body: 'ok' });
    }
    if (pathname.startsWith('/rooms/')) return route.fulfill({
      contentType: 'text/html', headers: { 'Referrer-Policy': 'no-referrer' }, body: '<!doctype html><meta charset="utf-8"><button id="watch">Watch</button>' +
        (remote ? '' : '<input hidden type="file">') + '<video muted autoplay playsinline width="960" height="540"></video>' +
        '<script type="module" src="/page.js"></script>',
    });
    if (['/receiver.js','/page.js','/source.js','/host.js','/seat.js','/control.js','/position.js'].includes(pathname)) {
      return route.fulfill({ contentType: 'application/javascript',
        path: join(dir, pathname === '/receiver.js' ? '../../public/rtc-receiver.js' : pathname.slice(1)) });
    }
    return route.continue();
  });
  page.on('pageerror', error => console.log('Page exception', i, error.name));
  await page.goto(origin + link);
  if (i === 0 && !remote) await page.setInputFiles('input', resolve(source));
  await page.evaluate(args => window.setup(...args), ['/assets/' + sdk, i === 0 ? digest : undefined, controls]);
  console.log('Ready to confirm', i, browser.version());
}
async function run() {
  app = await startServer({ dataDir, port, privateStore, hostPoll: request => publisher?.poll(request),
    rtcMedia: createRtcMedia({ clockNow: Date.now }, { publisher: { prepare: (...args) => publisher.prepare(...args) } }),
    importVideo,
  });
  const { origin } = app;
  const created = await fetch(origin + '/api/rooms', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: randomUUID(), url: remote ? source : 'https://www.bilibili.com/video/BV1TDyazeEuY' }),
  });
  if (created.status !== 201) throw Error('Creation failed');
  const room = await created.json();
  if (remote) {
    // Import and verify before the short RTC credentials or opening window start.
    const deadline = Date.now() + 30 * 60_000;
    const token = room.managementLink.split('#')[1];
    while (true) {
      const response = await fetch(origin + '/api/rooms/' + room.id, {
        headers: { Authorization: 'Bearer ' + token },
      });
      const view = await response.json();
      if (!response.ok || ['failed', 'expired'].includes(view.status) || Date.now() > deadline) {
        throw Error('Import unavailable');
      }
      if (view.status === 'ready') break;
      await sleep(500);
    }
    await app.cleanSources();
  }
  publisher = createHostTrial({ ...sign(), signSource: privateStore?.signSource, renew() {
    const result = sign();
    return { token: result.grant.token, expiresAt: result.expiresAt };
  } });
  await browse(room.managementLink, 0);
  await browse(room.viewingLink, 1);
  const begin = Date.now();
  await Promise.all(pages.map(page => page.click('#watch')));
  await Promise.all(pages.map(page => page.waitForFunction(() => window.trial.failure ||
    window.trial.stage === 'ready', null, { timeout: 11000 })));
  const state = () => Promise.all(pages.map(page => page.evaluate(() => window.inspectPlayback())));
  const first = await state();
  console.log('Opening', Date.now() - begin, first);
  if (first.some(row => row.stage !== 'ready' || row.failure)) throw Error('Opening failed');
  await Promise.all(pages.map(page => page.evaluate(() => window.releaseSeat())));
  console.log('Ready submitted', Date.now() - begin);
  const start = Date.now();
  const observations = [];
  let pauseClick, pausedSince, continueClicked = false;
  while (Date.now() - start < 120000) {
    const previous = observations.at(-1)?.[1][0].position ?? 0;
    await sleep(controls && previous >= 83 && !continueClicked ? 50 : 1000);
    const pair = await state();
    observations.push([Date.now() - start, pair]);
    if (observations.length % 10 === 1) console.log('Received', observations.length,
      pair.map(row => [row.stage, row.frames, row.audioBlocks, row.position]));
    if (pair.some(row => row.failure)) throw Error('Interrupted');
    if (controls && !pauseClick && pair[0].position >= 84.5) {
      await pages[1].click('#pause');
      pauseClick = Date.now();
      console.log('Guest paused', pair[0].position);
    } else if (pauseClick && !continueClicked) {
      if (pair[0].publisher === 'pause') pausedSince ??= Date.now();
      if (Date.now() - pauseClick > 7000) throw Error('Missing Pause receipt');
      if (!pausedSince || Date.now() - pausedSince < 4000) continue;
      if (pair.some(row => row.stage !== 'paused')) throw Error('Pause not acknowledged');
      await pages[0].click('#play');
      continueClicked = true;
      console.log('Host continued', pair[0].position);
    }
    if (pair[0].observationEnded) break;
  }
  await writeFile(join(destination, 'observations.json'), JSON.stringify(observations));
  if (!observations.at(-1)[1][0].observationEnded) throw Error('Incomplete');
  // Continue measuring the returns after closing the source gates. This does not prove drain.
  if (controls && !continueClicked) throw Error('Controls not exercised');
  await sleep(controls ? 4000 : 2000);
  const tail = await state();
  await writeFile(join(destination, 'tail.json'), JSON.stringify(tail));
  if (tail.some(row => row.failure || !row.remoteAudio || !row.remotePicture)) {
    throw Error('Receiver interrupted during tail observation');
  }
}

try {
  await run();
} catch (error) {
  // Never log exceptions that could contain a URL, UID, local path or credentials.
  console.error('Trial failed', error.name, error.stack?.match(/run\.js:(\d+)/)?.[1]);
  process.exitCode = 1;
} finally {
  const results = await Promise.allSettled(pages.map(async (page, i) => {
    console.log('Final state', i, await page.evaluate(() => window.inspectPlayback?.()));
    const trace = await page.evaluate(() => window.__sync);
    await writeFile(prefix(i) + '.json', JSON.stringify(trace));
    console.log('Saved', i, await page.evaluate(() => window.capStop()));
  }));
  if (results.some(r => r.status === 'rejected')) process.exitCode = 1;
  await Promise.allSettled(pages.map(page => page.evaluate(() => window.cleanup?.())));
  await Promise.all(browsers.map(browser => browser.close()));
  publisher?.browserClosed();
  await app?.close();
  await rm(dataDir, { recursive: true, force: true });
  console.log('Closed isolated browsers and Room');
}
