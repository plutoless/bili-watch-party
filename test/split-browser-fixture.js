import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, symlink } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

async function createLoopbackTls(directory) {
  const key = join(directory, 'key.pem');
  const cert = join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-nodes', '-days', '1', '-newkey', 'rsa:2048',
    '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  return {
    key: await readFile(key),
    cert: await readFile(cert),
  };
}

export async function startSplitFixture(directory, releaseSha) {
  const webOutput = join(directory, 'web');
  await mkdir(webOutput);
  const checkout = fileURLToPath(new URL('../', import.meta.url));
  await cp(join(checkout, 'public'), join(webOutput, 'public'), { recursive: true });
  await cp(join(checkout, 'scripts/build-web.js'), join(webOutput, 'scripts/build-web.js'), { recursive: true });
  await cp(join(checkout, 'src/rtc-web.js'), join(webOutput, 'src/rtc-web.js'), { recursive: true });
  await cp(join(checkout, 'src/cover.js'), join(webOutput, 'src/cover.js'));
  await cp(join(checkout, 'web'), join(webOutput, 'web'), { recursive: true });
  await cp(join(checkout, 'package.json'), join(webOutput, 'package.json'));
  await symlink(join(checkout, 'node_modules'), join(webOutput, 'node_modules'));
  const tls = await createLoopbackTls(directory);
  const assets = {
    '/index.html': 'text/html; charset=utf-8',
    '/style.css': 'text/css',
  };
  const web = createServer(tls, async (req, res) => {
    const path = new URL(req.url, 'https://localhost').pathname;
    const asset = path === '/' || path === '/pair' || /^\/rooms\/[a-f0-9-]+$/.test(path)
      ? '/index.html' : path;
    let type = Object.hasOwn(assets, asset) ? assets[asset] : undefined;
    if (/^\/assets\/[\w-]+\.(js|css|webp|woff2)$/.test(asset)) {
      type = asset.endsWith('.woff2') ? 'font/woff2' : asset.endsWith('.webp') ? 'image/webp' : asset.endsWith('.js') ? 'text/javascript' : 'text/css';
    }
    if (!type) return res.writeHead(404).end();
    const data = await readFile(join(webOutput, 'dist', asset)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!data) return res.writeHead(404).end();
    res.writeHead(200, {
      'Content-Type': type, 'Content-Security-Policy': "frame-ancestors 'none'",
      'Permissions-Policy': 'microphone=(self), camera=(self)', 'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  });
  let backend;
  const api = createServer(tls, (req, res) => {
    const upstream = request(backend + req.url, { method: req.method, headers: req.headers }, received => {
      if (res.destroyed) return;
      res.writeHead(received.statusCode, received.headers);
      received.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  async function listen(server) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    return 'https://127.0.0.1:' + server.address().port;
  }
  const close = async () => {
    await Promise.all([web, api].map(server => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })));
  };
  try {
    const [webOrigin, apiOrigin] = await Promise.all([listen(web), listen(api)]);
    execFileSync(process.execPath, ['scripts/build-web.js'], {
      cwd: webOutput,
      env: { ...process.env, API_ORIGIN: apiOrigin, MEDIA_ORIGIN: '', RELEASE_SHA: releaseSha },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    return { webOrigin, apiOrigin, bind(app) { backend = app.localOrigin; }, close };
  } catch (error) {
    await close();
    throw error;
  }
}
