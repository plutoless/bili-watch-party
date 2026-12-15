import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { openHostEnrollment } from './host-enrollment.js';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createImporter, ImportError, parseSource, probeLegacySource } from './importer.js';
import { configuredPrivateStore } from './private-store.js';
import { openRooms } from './rooms.js';
import { configuredAgoraRtc, mediaProcessEnv } from './agora-rtc.js';
import { createRoomOpening, hostPlaybackActions } from './room-opening.js';
import { createRtcMedia } from './rtc-media.js';
import { loadPackagedRtcRuntime } from './rtc-runtime.js';
import { rtcConnect } from './rtc-web.js';

const lifetime = 12 * 60 * 60;
const cookieName = 'watch_party_host';
const pairingCookieName = id => 'watch_party_pairing_' + id;
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const uuidPattern = new RegExp('^' + uuid + '$');
const isUuid = value => typeof value === 'string' && uuidPattern.test(value);
const roomRoute = new RegExp('^/api/rooms/(' + uuid + ')(?:/(retry|playback|open|presence))?$');
const pageRoute = new RegExp('^/rooms/' + uuid + '$');
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(res, status, payload) {
  if (payload === undefined) {
    res.writeHead(status).end();
    return;
  }
  const json = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': json.length }).end(json);
}

async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new HttpError(415, '请求需要 JSON 格式。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 4096) {
      req.resume();
      throw new HttpError(413, '请求太长。');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '无法读取请求。');
  }
}

function getCookie(req, name) {
  return req.headers.cookie?.split(';').map(value => value.trim())
    .find(value => value.startsWith(name + '='))?.slice(name.length + 1);
}

function sessionCookie(name, token, secure) {
  return name + '=' + token + '; Path=/; HttpOnly; SameSite=Strict' + (secure ? '; Secure' : '');
}

function validateHttpsOrigin(value, name) {
  const origin = URL.parse(value);
  if (origin?.protocol !== 'https:' || origin.origin !== value) {
    throw new Error(name + ' 必须是 HTTPS 源地址，且无结尾斜杠。');
  }
}

function hostSession(now) {
  const secret = randomBytes(32);
  const sign = payload => createHmac('sha256', secret).update(payload).digest('base64url');
  return {
    issue(secure) {
      const payload = Math.floor(now() / 1000 + lifetime) + '.' + randomBytes(16).toString('hex');
      return sessionCookie(cookieName, payload + '.' + sign(payload), secure) + '; Max-Age=' + lifetime;
    },
    verify(req) {
      const cookie = getCookie(req, cookieName);
      const token = /^(\d{1,12}\.[a-f0-9]{32})\.([\w-]{43})$/.exec(cookie ?? '');
      return token && Number(token[1].split('.')[0]) > now() / 1000 &&
        timingSafeEqual(Buffer.from(token[2]), Buffer.from(sign(token[1])));
    },
  };
}

export async function startServer({
  dataDir = join(homedir(), '.bili-watch-party'),
  port = 3000,
  now = Date.now,
  publicOrigin,
  webOrigin,
  releaseSha,
  importVideo = createImporter(),
  rtcMedia,
  privateStore,
  probeLegacy,
  scheduleRoomDeadline,
} = {}) {
  if (publicOrigin) validateHttpsOrigin(publicOrigin, 'PUBLIC_ORIGIN');
  if (webOrigin) {
    validateHttpsOrigin(webOrigin, 'WEB_ORIGIN');
    if (!publicOrigin || webOrigin === publicOrigin) {
      throw new Error('拆分部署需要不同的 WEB_ORIGIN 和 PUBLIC_ORIGIN。');
    }
  }
  const secure = Boolean(publicOrigin);
  const sessions = hostSession(now);
  const rooms = openRooms(dataDir, importVideo, { now, privateStore, probeLegacy });
  const enrollment = openHostEnrollment(dataDir);
  const { pairing, presence } = rooms;
  const openings = new Map();
  const playbackNow = now === Date.now ? () => performance.now() : now;
  let origin = publicOrigin;

  const hostRequests = new WeakSet();
  function requireHost(req) {
    if (!hostRequests.has(req)) throw new HttpError(401, '请先以房主身份登录。');
  }

  function pairingToken(req) {
    const id = pairing.requestId();
    return id ? getCookie(req, pairingCookieName(id)) : null;
  }

  async function pairingEntry(req, res) {
    let token = pairingToken(req);
    if (req.method === 'POST') {
      const body = await readJson(req);
      if (!isUuid(body?.attemptId)) throw new HttpError(400, '缺少配对请求标识。');
      const result = pairing.redeem(body.token, body.attemptId);
      if (!result) throw new HttpError(409, '此配对邀请已使用、过期或被撤销。');
      token = result.token;
      const name = pairingCookieName(result.requestId);
      const oldCookies = (req.headers.cookie ?? '').split(';').map(cookie => cookie.trim().split('=')[0])
        .filter(cookie => cookie !== name && cookie.startsWith(pairingCookieName('')) &&
          isUuid(cookie.slice(pairingCookieName('').length)));
      res.setHeader('Set-Cookie', [
        sessionCookie(name, token, secure) + '; Max-Age=34560000',
        ...oldCookies.map(cookie => sessionCookie(cookie, '', secure) + '; Max-Age=0'),
      ]);
    }
    const guest = pairing.guest(token);
    return send(res, 200, guest.state === 'paired'
      ? { state: 'paired', roomId: rooms.latestRoom(guest.requestId) } : guest);
  }

  async function managePairing(req, res) {
    if (req.method === 'POST') {
      const body = await readJson(req);
      requireHost(req);
      switch (body?.action) {
        case 'invite':
          if (!pairing.generate()) throw new HttpError(409, '请先撤销当前配对。');
          break;
        case 'approve':
          if (!isUuid(body.requestId) || !rooms.approvePairing(body.requestId)) {
            throw new HttpError(409, '此配对申请已失效。');
          }
          break;
        case 'revoke':
          pairing.revoke();
          for (const opening of openings.values()) opening.refresh();
          break;
        default: throw new HttpError(400, '请选择配对操作。');
      }
    } else requireHost(req);
    return send(res, 200, pairing.hostView());
  }

  async function pairedRoom(req, res, id, action) {
    const guest = pairing.identity(pairingToken(req));
    const role = hostRequests.has(req) ? 'host' : rooms.guestEligible(id, guest) ? 'guest' : null;
    if (!role) throw new HttpError(401, '请使用已配对的浏览器，或以房主身份登录。');
    if (action && !['open', 'presence', 'retry'].includes(action) && !(action === 'playback' && rtcMedia)) {
      throw new HttpError(404, '此房间不支持该操作。');
    }
    const body = action ? await readJson(req) : null;
    const guestEligible = () => rooms.guestEligible(id, pairing.active());
    const view = (binding, includeReceiver = true) => ({
      ...rooms.getPaired(id), role, presence: presence.view(id, guestEligible()),
      ...(openings.has(id) && { playback: openings.get(id).observe(role, binding, includeReceiver) }),
    });
    const room = rooms.getPaired(id);
    if (!room) throw new HttpError(404, '找不到房间。');
    if (!action) {
      opening();
      return send(res, 200, view());
    }

    function opening() {
      if (rtcMedia && !openings.has(id)) {
        openings.set(id, createRoomOpening(id, {
          media: rtcMedia, room: () => rooms.getPaired(id), source: attempt => rooms.pairedSource(id, attempt),
          seatCurrent: (role, binding) => (role !== 'guest' || guestEligible()) && presence.current(id, role, binding),
          guestEligible, now, monotonic: playbackNow, schedule: scheduleRoomDeadline,
          emptySince: () => presence.lastLeaseExpiry(id, guestEligible()),
          parkedRoom: rooms.parkedRoom(id),
          claimPlaybackDispatch: () => rooms.claimPlaybackDispatch(id),
          holdSource: () => rooms.holdSource(id),
          releaseSource: token => rooms.releaseSource(id, token),
          saveParked: (position, stoppedAt) => rooms.saveParkedRoom(id, position, stoppedAt),
          clearParked: () => rooms.clearParkedRoom(id),
          saveTerminal: outcome => rooms.savePairedTerminal(id, outcome),
        }));
      }
      return openings.get(id);
    }

    if (action === 'open') {
      if (!isUuid(body?.tabId) || !isUuid(body?.pageId) ||
          !Number.isSafeInteger(body?.generation) || body.generation < 1) {
        throw new HttpError(400, '房间页面标识无效。');
      }
      openings.get(id)?.refresh();
      const binding = presence.open(id, role, body);
      if (!binding) return send(res, 409, view());
      opening();
      return send(res, 200, { ...view(binding), binding });
    }

    if (action === 'retry' && role !== 'host') throw new HttpError(403, '只有房主可以重试导入。');
    if (!isUuid(body?.binding)) throw new HttpError(400, '房间席位标识无效。');
    if (action === 'retry' && (!Number.isSafeInteger(body.attempt) || body.attempt < 1)) {
      throw new HttpError(400, '缺少导入次数。请刷新房间后重试。');
    }
    if (!presence.owns(id, role, body.binding)) return send(res, 409, view());
    if (action === 'playback' && hostPlaybackActions.includes(body.action)) {
      if (role !== 'host') throw new HttpError(403, '只有房主可以操作共享播放。');
      if (![body.commandId, body.publication, body.controlRevision].every(isUuid) ||
          (body.action === 'seek' ? !Number.isFinite(body.position) : body.position !== undefined)) {
        throw new HttpError(400, '观影操作无效。');
      }
      if (!presence.current(id, role, body.binding) || !opening().control(role, body.binding, body)) {
        return send(res, 409, { ...view(body.binding, false), playbackConflict: true });
      }
      presence.renew(id, role, body.binding);
      return send(res, 200, view(body.binding));
    }
    opening()?.refresh();
    if (action === 'playback') {
      const receiverActions = ['ready', 'lost', 'permission-pending'];
      if (!isUuid(body.revision) || !['confirm', 'cancel', 'resume', ...receiverActions].includes(body.action) ||
          (receiverActions.includes(body.action) && (!isUuid(body.publication) || !isUuid(body.proof)))) {
        throw new HttpError(400, '观影操作无效。');
      }
      if (role !== 'host' && ['cancel', 'resume'].includes(body.action)) {
        throw new HttpError(403, '只有房主可以操作观影。');
      }
      if (!opening().command(role, body.binding, body)) {
        return send(res, 409, { ...view(body.binding, false), playbackConflict: true });
      }
    }
    if (action === 'retry') {
      if (!room.error?.retryable || room.playbackTerminal || body.attempt !== room.attempt) return send(res, 200, view());
      rooms.retryPaired(id, body.attempt);
    }
    presence.renew(id, role, body.binding);
    return send(res, 200, view(body.binding));
  }

  async function route(req, res) {
    const path = new URL(req.url, 'http://localhost').pathname;
    const method = req.method;
    const requestOrigin = req.headers.origin;
    if (webOrigin && (path.startsWith('/api/') || path.startsWith('/media/'))) {
      res.setHeader('Vary', 'Origin');
      if (requestOrigin !== undefined && requestOrigin !== webOrigin) {
        throw new HttpError(403, '请从本应用网页访问。');
      }
      if (requestOrigin === webOrigin) {
        res.setHeader('Access-Control-Allow-Origin', webOrigin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Range');
        if (method === 'OPTIONS') {
          res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
          return send(res, 204);
        }
      }
    }
    if (method === 'POST' && requestOrigin !== (webOrigin || origin)) {
      throw new HttpError(403, '请从本应用网页提交。');
    }
    if (path === '/api/release' && method === 'GET' && releaseSha) {
      return send(res, 200, { sha: releaseSha });
    }
    if (path === '/api/session' && method === 'POST') {
      const body = await readJson(req);
      const device = enrollment.redeem(body?.enrollment, now());
      if (!device) throw new HttpError(401, '授权链接已失效，请向管理员索取新的房主授权链接。');
      res.setHeader('Set-Cookie', [sessions.issue(secure),
        sessionCookie('watch_party_device', device, secure) + '; Max-Age=34560000']);
      return send(res, 204);
    }

    if (path.startsWith('/api/')) {
      if (sessions.verify(req)) hostRequests.add(req);
      else if (enrollment.enrolled(getCookie(req, 'watch_party_device'))) {
        hostRequests.add(req);
        res.setHeader('Set-Cookie', sessions.issue(secure));
      }
    }
    if (path === '/api/pairing/entry' && ['GET', 'POST'].includes(method)) return pairingEntry(req, res);
    if (path === '/api/pairing' && ['GET', 'POST'].includes(method)) return managePairing(req, res);
    const match = roomRoute.exec(path);
    if (match) {
      const [, id, action] = match;
      if (method !== (action ? 'POST' : 'GET')) throw new HttpError(405, '此房间不支持该请求方式。');
      return pairedRoom(req, res, id, action);
    }
    if (path.startsWith('/api/')) {
      requireHost(req);
      if (path === '/api/session' && method === 'GET') return send(res, 204);
      if (path === '/api/paired-rooms' && method === 'POST') {
        const body = await readJson(req);
        requireHost(req);
        if (!isUuid(body?.requestId)) throw new HttpError(400, '缺少新建观影请求标识。');
        const result = rooms.submit(parseSource(body.url), body.requestId);
        if (!result) throw new HttpError(409, '此请求已用于其他影片。请重新提交。');
        return send(res, result.created ? 201 : 200, result.room);
      }
    }

    const asset = path === '/' || path === '/pair' || pageRoute.test(path) ? '/index.html' : path;
    const isAsset = /^\/assets\/[\w-]+\.(?:js|css)$/.test(asset);
    if (method === 'GET' && (asset === '/index.html' || asset === '/style.css' || isAsset)) {
      const file = await readFile(new URL('../dist-local' + asset, import.meta.url)).catch(error => {
        if (error.code === 'ENOENT') throw new HttpError(404, '找不到这个页面。');
        throw error;
      });
      const type = asset.endsWith('.js') ? 'text/javascript' : asset.endsWith('.css') ? 'text/css' : 'text/html';
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(file);
      return;
    }
    throw new HttpError(404, '找不到这个页面。');
  }

  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Permissions-Policy', 'microphone=()');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" +
      "; connect-src 'self' " + rtcConnect + "; worker-src 'self' blob:; media-src 'self' blob:");
    route(req, res).catch(error => {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      if (error instanceof ImportError) return send(res, 400, { error: error.toJSON() });
      if (error instanceof HttpError) return send(res, error.status, { error: { message: error.message } });
      console.error('请求处理失败。');
      send(res, 500, { error: { message: '服务暂时不可用，请稍后再试。' } });
    });
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
  } catch (error) {
    enrollment.close();
    await rooms.close();
    throw error;
  }
  const localOrigin = 'http://127.0.0.1:' + server.address().port;
  origin ??= localOrigin;
  let shutdown;
  return {
    origin,
    localOrigin,
    cleanSources: rooms.cleanSources,
    close() {
      shutdown ??= new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      }).then(async () => {
        const closed = await Promise.all([...openings.values()].map(opening => opening.close()));
        if (closed.includes(false)) throw new Error('RTC reader or publisher cleanup remains unconfirmed');
        enrollment.close();
        await rooms.close();
      }).catch(error => {
        shutdown = undefined;
        throw error;
      });
      return shutdown;
    },
  };
}

export async function startService(env) {
  const runtime = await loadPackagedRtcRuntime(env, { serviceStartup: true });
  try {
    const agora = configuredAgoraRtc(env, runtime);
    const importTools = { ffmpeg: env.FFMPEG_PATH, ffprobe: env.FFPROBE_PATH, env: mediaProcessEnv(env) };
    const app = await startServer({
      dataDir: env.DATA_DIR,
      port: Number(env.PORT ?? 3000),
      publicOrigin: env.PUBLIC_ORIGIN,
      webOrigin: env.WEB_ORIGIN,
      releaseSha: env.RELEASE_SHA,
      importVideo: createImporter(importTools),
      privateStore: configuredPrivateStore(env),
      probeLegacy: (path, duration, signal) => probeLegacySource(path, duration, signal, importTools),
      rtcMedia: agora && createRtcMedia(agora),
    });
    return { async close() { await app.close(); await runtime?.close(); } };
  } catch (error) {
    await runtime?.close();
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url && process.argv[2] === '--check-rtc-runtime') {
  const runtime = await loadPackagedRtcRuntime(process.env);
  try {
    if (!configuredAgoraRtc(process.env, runtime)) throw new Error('Owned RTC is not configured');
    if (process.argv[3] === '--require-playback-receipts') {
      const publisher = runtime.acquirePublisher({ duration: 1 });
      if (!publisher.playbackReceipts || !publisher.positionedOpening) {
        throw new Error('Owned RTC runtime lacks approved playback receipts');
      }
    }
  } finally {
    await runtime?.close();
  }
} else if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const app = await startService(process.env);
  console.log('房主入口已启动。');
  function shutdown() {
    app.close().catch(() => { process.exitCode = 1; });
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
