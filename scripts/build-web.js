import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readRtcSdk, rtcConnect, rtcSdkAsset, withRtcSdk } from '../src/rtc-web.js';

const origin = URL.parse(process.env.API_ORIGIN ?? '');
if (origin?.protocol !== 'https:' || origin.origin !== process.env.API_ORIGIN ||
    !/^[a-z0-9.-]+$/.test(origin.hostname)) {
  throw new Error('API_ORIGIN 必须是 HTTPS 源地址，且无结尾斜杠。');
}
const releaseSha = process.env.RELEASE_SHA;
if (releaseSha && !/^[0-9a-f]{40}$/.test(releaseSha)) throw new Error('RELEASE_SHA 无效。');
const mediaOrigin = process.env.MEDIA_ORIGIN;
if (mediaOrigin) {
  const media = URL.parse(mediaOrigin);
  if (media?.protocol !== 'https:' || media.origin !== mediaOrigin ||
      !/^[a-z0-9.-]+$/.test(media.hostname) || mediaOrigin === origin.origin) {
    throw new Error('MEDIA_ORIGIN 必须是独立的 HTTPS 源地址，且无结尾斜杠。');
  }
}

const output = new URL('../dist/', import.meta.url);
const source = new URL('../public/', import.meta.url);
const hostCandidate = process.argv.includes('--host-candidate');
const html = await readFile(new URL('index.html', source), 'utf8');
const rtcSdk = !hostCandidate && process.env.RTC_WEB_SDK_FILE !== undefined
  ? await readRtcSdk(process.env.RTC_WEB_SDK_FILE) : undefined;
const rtcEnabled = hostCandidate || Boolean(rtcSdk);
const policy = "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; " +
  'connect-src ' + origin.origin + (rtcEnabled ? ' ' + rtcConnect : '') +
  '; media-src ' + origin.origin + (mediaOrigin ? ' ' + mediaOrigin : '') +
  (rtcEnabled ? " blob:; worker-src 'self' blob:" : '');
const page = html.replace('<meta charset="utf-8">', `<meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="${policy}">
  <meta name="watch-api-origin" content="${origin.origin}">` +
  (releaseSha ? `\n  <meta name="watch-release" content="${releaseSha}">` : ''));

await rm(output, { recursive: true, force: true });
await mkdir(output);
if (rtcSdk) await writeFile(new URL(rtcSdkAsset, output), rtcSdk);
let entry = rtcSdk ? withRtcSdk(page) : page;
if (hostCandidate) {
  const legacyEntry = '<script type="module" src="/app.js"></script>';
  if (!entry.includes(legacyEntry)) throw new Error('Cannot find the legacy web entry script.');
  const { build } = await import('vite');
  const { fileURLToPath } = await import('node:url');
  await build({
    configFile: fileURLToPath(new URL('../web/vite.config.js', import.meta.url)),
    build: { outDir: fileURLToPath(output), emptyOutDir: false },
  });
  const manifest = new URL('.vite/manifest.json', output);
  const { file } = JSON.parse(await readFile(manifest, 'utf8'))['src/entry.ts'];
  entry = entry.replace(legacyEntry, `<meta name="watch-web-candidate" content="react">
  <script type="module" src="/${file}"></script>`);
  await rm(new URL('.vite/', output), { recursive: true, force: true });
}
await writeFile(new URL('index.html', output), entry);
for (const file of ['app.js', 'player.js', 'rtc-receiver.js', 'style.css']) {
  await copyFile(new URL(file, source), new URL(file, output));
}
await copyFile(new URL(import.meta.resolve('xgplayer')), new URL('xgplayer.js', output));
