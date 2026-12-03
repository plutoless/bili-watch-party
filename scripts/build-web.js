import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';

const rtcSdkSize = 1_632_509;
const rtcSdkDigest = '31eef1a11301aea58e4df3e584ff16b285f3dc2585c21fca75b75d6583ca0f0b';
const rtcSdkAsset = 'AgoraRTC_N-production.js';
const signaling = ['agora.io', 'agoralab.co', 'rtnsvc.com', 'rtesvc.com', 'sd-rtn.com'];

async function readRtcSdk(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => {
    throw new Error('无法读取 RTC_WEB_SDK_FILE 指定的本地 SDK。');
  });
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== rtcSdkSize) {
      throw new Error('RTC_WEB_SDK_FILE 必须是大小与固定版本一致的普通文件。');
    }
    // Read at most one extra byte to verify EOF on the same descriptor.
    const bytes = Buffer.alloc(rtcSdkSize + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== rtcSdkSize) throw new Error('RTC_WEB_SDK_FILE 的文件大小在读取时发生变化。');
    return bytes.subarray(0, rtcSdkSize);
  } finally {
    await file.close();
  }
}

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
const html = await readFile(new URL('index.html', source), 'utf8');
let rtcSdk;
if (process.env.RTC_WEB_SDK_FILE !== undefined) {
  rtcSdk = await readRtcSdk(process.env.RTC_WEB_SDK_FILE);
  if (createHash('sha256').update(rtcSdk).digest('hex') !== rtcSdkDigest) {
    throw new Error('Agora Web SDK 4.24.10 的 SHA-256 校验失败。');
  }
}
const rtcConnect = rtcSdk ? signaling.flatMap(domain => [`https://${domain}`, `https://*.${domain}`,
  `wss://${domain}`, `wss://*.${domain}`]).join(' ') : '';
const policy = "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; " +
  'connect-src ' + origin.origin + (rtcSdk ? ' ' + rtcConnect : '') +
  '; media-src ' + origin.origin + (mediaOrigin ? ' ' + mediaOrigin : '') +
  (rtcSdk ? " blob:; worker-src 'self' blob:" : '');
let page = html.replace('<meta charset="utf-8">', `<meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="${policy}">
  <meta name="watch-api-origin" content="${origin.origin}">` +
  (releaseSha ? `\n  <meta name="watch-release" content="${releaseSha}">` : '') +
  (rtcSdk ? `\n  <meta name="watch-rtc-sdk" content="${rtcSdkDigest}">` : ''));

if (rtcSdk) {
  const appScript = '  <script type="module" src="/app.js"></script>';
  if (!page.includes(appScript)) throw new Error('找不到 RTC SDK 所需的应用脚本入口。');
  page = page.replace(appScript, `  <script src="/${rtcSdkAsset}"></script>\n${appScript}`);
}

await rm(output, { recursive: true, force: true });
await mkdir(output);
if (rtcSdk) await writeFile(new URL(rtcSdkAsset, output), rtcSdk);
await writeFile(new URL('index.html', output), page);
for (const file of ['app.js', 'player.js', 'rtc-receiver.js', 'style.css']) {
  await copyFile(new URL(file, source), new URL(file, output));
}
await copyFile(new URL(import.meta.resolve('xgplayer')), new URL('xgplayer.js', output));
