import { createLiveSharing } from './live-sharing.js';
import { coverSources } from './cover.js';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createImporter, ImportError, parseSource, probeLegacySource } from './importer.js';
import { configuredPrivateStore } from './private-store.js';
import { openRooms } from './rooms.js';
import { configuredAgoraRtc, mediaProcessEnv } from './agora-rtc.js';
import { createRoomOpening, playbackActions, resumeDeadline } from './room-opening.js';
import { createMacPublisher } from './mac/bridge.js';
import { createRtcMedia } from './rtc-media.js';
import { loadPackagedRtcRuntime } from './rtc-runtime.js';
import { createPopcorn } from './popcorn.js';
import { rtcConnect } from './rtc-web.js';

const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const uuidPattern = new RegExp('^' + uuid + '$');
const isUuid = value => typeof value === 'string' && uuidPattern.test(value);
const roomRoute = new RegExp('^/api/rooms/(' + uuid + ')(?:/(retry|playback|open|presence|popcorn|chat|live))?$');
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

function validateHttpsOrigin(value, name) {
  const origin = URL.parse(value);
  if (origin?.protocol !== 'https:' || origin.origin !== value) {
    throw new Error(name + ' 必须是 HTTPS 源地址，且无结尾斜杠。');
  }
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
  const rooms = openRooms(dataDir, importVideo, { now, privateStore, probeLegacy });
  const { presence } = rooms;
  const sharing = createLiveSharing(presence, rtcMedia?.participant);
  const openings = new Map();
  const playbackNow = now === Date.now ? () => performance.now() : now;
  const popcorn = createPopcorn(playbackNow);
  let origin = publicOrigin;

  async function pairedRoom(req, res, id, action) {
    const access = rooms.access(id, /^Bearer ([\w-]{43})$/.exec(req.headers.authorization)?.[1]);
    if (!access) throw new HttpError(401, '请使用此房间的管理链接或观看链接。');
    const { role } = access;
    if (action && !['open', 'presence', 'retry', 'popcorn', 'chat', 'live'].includes(action) && !(action === 'playback' && rtcMedia)) {
      throw new HttpError(404, '此房间不支持该操作。');
    }
    const body = action ? await readJson(req) : null;
    const view = (binding, includeReceiver = true) => {
      const current = rooms.getPaired(id);
      return {
        ...current, ...access, presence: presence.view(id),
        ...(binding && presence.current(id, role, binding) && { popcorn: popcorn(current) }),
        ...(openings.has(id) && { playback: openings.get(id).observe(role, binding, includeReceiver) }),
      };
    };
    const room = rooms.getPaired(id);
    if (!room) throw new HttpError(404, '找不到房间。');
    if (!action) {
      opening();
      return send(res, 200, view());
    }

    function opening() {
      if (rtcMedia && !openings.has(id)) {
        openings.set(id, createRoomOpening(id, {
          media: rtcMedia, room: () => rooms.getPaired(id), source: attempt => rtcMedia.stage ? rooms.macSource(id, attempt) : rooms.pairedSource(id, attempt),
          offerRepair: path => rooms.offerRepair(id, path), startRepair: downgrade => rooms.startRepair(id, downgrade),
          interruptPlayback: (...args) => rooms.interruptPlayback(id, ...args),
          seatCurrent: (role, binding) => presence.current(id, role, binding),
          now, monotonic: playbackNow, schedule: scheduleRoomDeadline,
          emptySince: () => presence.lastLeaseExpiry(id),
          parkedRoom: rooms.parkedRoom(id),
          claimPlaybackDispatch: () => rooms.claimPlaybackDispatch(id),
          holdSource: () => rooms.holdSource(id),
          releaseSource: token => rooms.releaseSource(id, token),
          saveParked: (position, stoppedAt) => rooms.saveParkedRoom(id, position, stoppedAt),
          clearParked: () => rooms.clearParkedRoom(id),
          saveTerminal: (outcome, error) => rooms.savePairedTerminal(id, outcome, error),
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
      const claim = presence.open(id, role, body);
      if (!claim) return send(res, 409, view());
      if (claim.occupied) return send(res, 409, { occupied: true, role });
      const { binding } = claim;
      opening();
      if (!await sharing.transferred(id, role)) throw new HttpError(503, '正在切换通话频道，请稍候。');
      if (!presence.current(id, role, binding)) return send(res, 409);
      return send(res, 200, { ...view(binding), binding });
    }

    if (action === 'retry' && role !== 'host') throw new HttpError(403, '只有房主可以重试导入。');
    if (!isUuid(body?.binding)) throw new HttpError(400, '房间席位标识无效。');
    if (action === 'chat' || action === 'live') {
      const parked = rooms.parkedRoom(id);
      if (room.playbackTerminal || room.status === 'expired' || parked && now() >= resumeDeadline(parked.stoppedAt)) {
        rooms.chat.clear(id);
        sharing.clear(id);
        return send(res, 410);
      }
      if (!presence.owns(id, role, body.binding)) return send(res, 403);
      if (!presence.current(id, role, body.binding)) return send(res, 409);
      if (action === 'live') return send(res, 200, sharing.sync(id, role, body));
      if ((body.text !== undefined || body.clientId !== undefined) && !isUuid(body.clientId)) return send(res, 400);
      const result = rooms.chat.exchange(id, role, body);
      return send(res, result.status, result.body);
    }
    if (action === 'popcorn') {
      if (!presence.current(id, role, body.binding)) return send(res, 409);
      if (body.lane !== undefined && body.lane !== 0 && body.lane !== 1) throw new HttpError(400, '请选择左边或右边。');
      const result = popcorn(room, role, body);
      return result ? send(res, 200, result) : send(res, 409);
    }
    if (action === 'retry' && (!Number.isSafeInteger(body.attempt) || body.attempt < 1)) {
      throw new HttpError(400, '缺少导入次数。请刷新房间后重试。');
    }
    if (!presence.owns(id, role, body.binding)) return send(res, 409, view());
    if (action === 'playback' && playbackActions.includes(body.action)) {
      if (body.action === 'end' && role !== 'host') throw new HttpError(403, '只有房主可以结束房间。');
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
      if (body.action === 'renew' && [body.revision, body.publication, body.proof].every(isUuid)) {
        const token = opening().renew(role, body.binding, body);
        if (!token) return send(res, 409, { playbackConflict: true });
        return send(res, 200, { token });
      }
      const receiverActions = ['ready', 'gesture-ready', 'lost', 'connection-interrupted', 'connection-pending', 'media-pending', 'permission-pending', 'audience-expired', 'audience-renewal-failed', 'audience-renewed'];
      if (!isUuid(body.revision) || !['allow', 'confirm', 'cancel', 'resume', 'repair', 'repair-480p', 'end-interruption', 'hidden', 'visible', 'retry-renewal', ...receiverActions].includes(body.action) ||
          (receiverActions.includes(body.action) && (!isUuid(body.publication) || !isUuid(body.proof)))) {
        throw new HttpError(400, '观影操作无效。');
      }
      if (role !== 'host' && ['cancel', 'resume', 'repair', 'repair-480p', 'end-interruption', 'retry-renewal'].includes(body.action)) {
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
          res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range');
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
    // Older release probes expect a denied session on this retired endpoint.
    if (path === '/api/session' && method === 'GET') throw new HttpError(401, '请使用房间链接。');
    const match = roomRoute.exec(path);
    if (match) {
      const [, id, action] = match;
      if (method !== (action ? 'POST' : 'GET')) throw new HttpError(405, '此房间不支持该请求方式。');
      return pairedRoom(req, res, id, action);
    }
    if (path === '/api/rooms' && method === 'POST') {
      const body = await readJson(req);
      if (!isUuid(body?.requestId)) throw new HttpError(400, '缺少新建观影请求标识。');
      const result = rooms.submit(parseSource(body.url), body.requestId);
      if (!result) throw new HttpError(409, '此请求已用于其他影片。请重新提交。');
      return send(res, result.created ? 201 : 200, result.room);
    }

    const asset = path === '/' || path === '/pair' || pageRoute.test(path) ? '/index.html' : path;
    const isAsset = /^\/assets\/[\w-]+\.(?:js|css|webp|woff2)$/.test(asset);
    if (method === 'GET' && (asset === '/index.html' || asset === '/style.css' || isAsset)) {
      const file = await readFile(new URL('../dist-local' + asset, import.meta.url)).catch(error => {
        if (error.code === 'ENOENT') throw new HttpError(404, '找不到这个页面。');
        throw error;
      });
      const type = asset.endsWith('.js') ? 'text/javascript' : asset.endsWith('.css') ? 'text/css' : 'text/html';
      res.writeHead(200, { 'Content-Type': asset.endsWith('.woff2') ? 'font/woff2' : asset.endsWith('.webp') ? 'image/webp' : type + '; charset=utf-8' }).end(file);
      return;
    }
    throw new HttpError(404, '找不到这个页面。');
  }

  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Permissions-Policy', 'microphone=(self), camera=(self)');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" +
      "; img-src 'self' " + coverSources + "; connect-src 'self' " + rtcConnect + "; worker-src 'self' blob:; media-src 'self' blob:");
    route(req, res).catch(error => {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      if (error instanceof ImportError) return send(res, 400, { error: error.toJSON() });
      if (error instanceof HttpError) return send(res, error.status, { error: { message: error.message } });
      console.error('请求处理失败。');
      send(res, 500, { error: { message: '服务暂时不可用，请稍后再试。' } });
    });
  });
  rtcMedia?.attach?.(server);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
  } catch (error) {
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
      shutdown ??= (async () => {
        const drained = new Promise(resolve => {
          server.close(resolve);
          server.closeAllConnections();
        });
        const closed = await Promise.all([...openings.values()].map(opening => opening.close()));
        rtcMedia?.close?.();
        await drained;
        if (closed.includes(false)) throw new Error('RTC reader or publisher cleanup remains unconfirmed');
        await rooms.close();
      })().catch(error => {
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
    const privateStore = env.MAC_PUBLISHER_KEY === undefined ? configuredPrivateStore(env) : undefined;
    const publisher = env.MAC_PUBLISHER_KEY === undefined ? undefined :
      createMacPublisher({ agora, key: env.MAC_PUBLISHER_KEY });
    const importTools = { ffmpeg: env.FFMPEG_PATH, ffprobe: env.FFPROBE_PATH, env: mediaProcessEnv(env) };
    const app = await startServer({
      dataDir: env.DATA_DIR,
      port: Number(env.PORT ?? 3000),
      publicOrigin: env.PUBLIC_ORIGIN,
      webOrigin: env.WEB_ORIGIN,
      releaseSha: env.RELEASE_SHA,
      importVideo: publisher?.importer ?? createImporter({ ...importTools, runtime }),
      privateStore,
      probeLegacy: (path, duration, signal) => probeLegacySource(path, duration, signal, importTools),
      rtcMedia: agora && createRtcMedia(agora, { publisher }),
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
  console.log('观影服务已启动。');
  function shutdown() {
    app.close().catch(() => { process.exitCode = 1; });
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
