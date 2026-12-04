import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

const rtcSdkSize = 1_632_509;
const rtcSdkDigest = '31eef1a11301aea58e4df3e584ff16b285f3dc2585c21fca75b75d6583ca0f0b';
export const rtcSdkAsset = 'AgoraRTC_N-production.js';
const signaling = ['agora.io', 'agoralab.co', 'rtnsvc.com', 'rtesvc.com', 'sd-rtn.com'];

export async function readRtcSdk(path) {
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
    const sdk = bytes.subarray(0, rtcSdkSize);
    if (createHash('sha256').update(sdk).digest('hex') !== rtcSdkDigest) {
      throw new Error('Agora Web SDK 4.24.10 的 SHA-256 校验失败。');
    }
    return sdk;
  } finally {
    await file.close();
  }
}

export const rtcConnect = signaling.flatMap(domain => [`https://${domain}`, `https://*.${domain}`,
  `wss://${domain}`, `wss://*.${domain}`]).join(' ');

export function withRtcSdk(page) {
  const app = '  <script type="module" src="/app.js"></script>';
  if (!page.includes(app)) throw new Error('找不到 RTC SDK 所需的应用脚本入口。');
  return page.replace(app, `  <meta name="watch-rtc-sdk" content="${rtcSdkDigest}">\n  <script src="/${rtcSdkAsset}"></script>\n${app}`);
}
