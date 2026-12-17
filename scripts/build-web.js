import { coverSources } from '../src/cover.js';
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { rtcConnect } from '../src/rtc-web.js';

const local = process.argv.includes('--same-origin');
const origin = URL.parse(process.env.API_ORIGIN ?? '');
if (!local && (origin?.protocol !== 'https:' || origin.origin !== process.env.API_ORIGIN ||
    !/^[a-z0-9.-]+$/.test(origin.hostname))) {
  throw new Error('API_ORIGIN 必须是 HTTPS 源地址，且无结尾斜杠。');
}
const releaseSha = process.env.RELEASE_SHA;
if (releaseSha && !/^[0-9a-f]{40}$/.test(releaseSha)) throw new Error('RELEASE_SHA 无效。');
const mediaOrigin = !local && process.env.MEDIA_ORIGIN;
if (mediaOrigin) {
  const media = URL.parse(mediaOrigin);
  if (media?.protocol !== 'https:' || media.origin !== mediaOrigin ||
      !/^[a-z0-9.-]+$/.test(media.hostname) || mediaOrigin === origin.origin) {
    throw new Error('MEDIA_ORIGIN 必须是独立的 HTTPS 源地址，且无结尾斜杠。');
  }
}

const output = new URL(local ? '../dist-local/' : '../dist/', import.meta.url);
const source = new URL('../public/', import.meta.url);
const apiSource = local ? "'self'" : origin.origin;
const policy = "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; " +
  "img-src 'self' " + coverSources + '; connect-src ' + apiSource + ' ' + rtcConnect + '; media-src ' + apiSource +
  (mediaOrigin ? ' ' + mediaOrigin : '') + " blob:; worker-src 'self' blob:";

await build({
  configFile: fileURLToPath(new URL('../web/vite.config.js', import.meta.url)),
  build: { outDir: fileURLToPath(output), emptyOutDir: true },
});
const manifest = new URL('.vite/manifest.json', output);
const { file } = JSON.parse(await readFile(manifest, 'utf8'))['src/entry.ts'];
const html = await readFile(new URL('index.html', source), 'utf8');
const head = [
  `<meta http-equiv="Content-Security-Policy" content="${policy}">`,
  !local && `<meta name="watch-api-origin" content="${origin.origin}">`,
  releaseSha && `<meta name="watch-release" content="${releaseSha}">`,
  `<script type="module" src="/${file}"></script>`,
].filter(Boolean).join('\n  ');
await writeFile(new URL('index.html', output), html.replace('</head>', '  ' + head + '\n</head>'));
await copyFile(new URL('style.css', source), new URL('style.css', output));
await rm(new URL('.vite/', output), { recursive: true, force: true });
