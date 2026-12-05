import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, symlink } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function createLoopbackTls(directory) {
  const key = join(directory, 'key.pem');
  const cert = join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-nodes', '-days', '1', '-newkey', 'rsa:2048',
    '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  return readLoopbackTls(directory);
}

export async function readLoopbackTls(directory) {
  return {
    key: await readFile(join(directory, 'key.pem')),
    cert: await readFile(join(directory, 'cert.pem')),
  };
}

export async function startSplitFixture(directory, { mediaOrigin = '', tls, hostReleaseSha, beforeApiHeaders } = {}) {
  const webOutput = join(directory, 'web');
  await mkdir(webOutput);
  const checkout = fileURLToPath(new URL('../', import.meta.url));
  const webSource = hostReleaseSha ? checkout : process.env.BROWSER_WEB_SOURCE ?? checkout;
  await cp(join(webSource, 'public'), join(webOutput, 'public'), { recursive: true });
  await cp(join(webSource, 'scripts/build-web.js'), join(webOutput, 'scripts/build-web.js'), { recursive: true });
  await cp(join(webSource, 'src/rtc-web.js'), join(webOutput, 'src/rtc-web.js'), { recursive: true })
    .catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (hostReleaseSha) {
    await cp(join(webSource, 'web'), join(webOutput, 'web'), { recursive: true });
    await cp(join(webSource, 'package.json'), join(webOutput, 'package.json'));
  }
  await symlink(join(webSource, 'node_modules'), join(webOutput, 'node_modules'));
  tls ??= await createLoopbackTls(directory);
  const assets = {
    '/index.html': 'text/html; charset=utf-8',
    '/app.js': 'text/javascript',
    '/player.js': 'text/javascript',
    '/rtc-receiver.js': 'text/javascript',
    '/style.css': 'text/css',
    '/xgplayer.js': 'text/javascript',
  };
  const web = createServer(tls, async (req, res) => {
    const path = new URL(req.url, 'https://localhost').pathname;
    const asset = path === '/' || path === '/pair' || /^\/(rooms|invite)\/[a-f0-9-]+$/.test(path)
      ? '/index.html' : path;
    let type = Object.hasOwn(assets, asset) ? assets[asset] : undefined;
    if (hostReleaseSha && /^\/assets\/[\w-]+\.(js|css)$/.test(asset)) {
      type = asset.endsWith('.js') ? 'text/javascript' : 'text/css';
    }
    if (!type) return res.writeHead(404).end();
    const data = await readFile(join(webOutput, 'dist', asset)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!data) return res.writeHead(404).end();
    res.writeHead(200, {
      'Content-Type': type, 'Content-Security-Policy': "frame-ancestors 'none'",
      'Permissions-Policy': 'microphone=()', 'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  });
  let backend;
  const api = createServer(tls, (req, res) => {
    const upstream = request(backend + req.url, { method: req.method, headers: req.headers }, async received => {
      if (beforeApiHeaders) {
        try {
          await beforeApiHeaders(req, received.headers);
        } catch {
          return res.destroy();
        }
      }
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
    execFileSync(process.execPath, ['scripts/build-web.js', ...(hostReleaseSha ? ['--host-candidate'] : [])], {
      cwd: webOutput,
      env: { ...process.env, API_ORIGIN: apiOrigin, MEDIA_ORIGIN: mediaOrigin,
        ...(hostReleaseSha && { RELEASE_SHA: hostReleaseSha }) },
      stdio: hostReleaseSha ? ['ignore', 'ignore', 'inherit'] : 'ignore',
    });
    return { webOrigin, apiOrigin, bind(app) { backend = app.localOrigin; }, close };
  } catch (error) {
    await close();
    throw error;
  }
}
