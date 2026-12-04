import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fstatSync, readSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { startServer, startService } from '../src/server.js';
import { configuredAgoraRtc } from '../src/agora-rtc.js';

const { AccessToken2, ServiceRtc } = createRequire(import.meta.url)('agora-token/src/AccessToken2');
const appId = '0'.repeat(32);
const certificate = '1'.repeat(32);
const password = 'synthetic-issuer-password';
const url = 'https://www.bilibili.com/video/BV1TDyazeEuY';
const domain = 'linux-boottime:abcd:time:[1]';
const env = { HOST_PASSWORD: password, PORT: '0', AGORA_APP_ID: appId, AGORA_APP_CERTIFICATE: certificate };

const readerScript = `
  if ('AGORA_APP_CERTIFICATE' in process.env || 'AGORA_APP_ID' in process.env ||
      !require('node:fs').fstatSync(3).isFile()) process.exit(2);
  let index = 0;
  process.stdin.on('data', data => {
    for (const byte of data) {
      if (byte !== 78) process.exit(2);
      const header = Buffer.alloc(24);
      header[0] = index++ === 0 ? 86 : 65;
      header[1] = index === 1 ? 1 : 0;
      header.writeUInt32LE(2, 4);
      process.stdout.write(Buffer.concat([header, Buffer.alloc(2)]));
    }
  });
`;
const publisherScript = `
  const fs = require('node:fs');
  const { Socket } = require('node:net');
  const { createInterface } = require('node:readline');
  const startup = JSON.parse(process.argv[1]);
  if ('AGORA_APP_CERTIFICATE' in process.env || 'AGORA_APP_ID' in process.env ||
      !fs.fstatSync(7).isFile() || fs.fstatSync(7).nlink !== 0 || !fs.readFileSync(7).length) process.exit(2);
  const reply = row => fs.writeSync(6, JSON.stringify(row) + '\\n');
  let spent = false;
  const stop = new Socket({ fd: 8, readable: true, writable: false });
  stop.on('end', () => {
    if (spent) return;
    reply({ event: 'startup-close', startupId: startup.id, generation: startup.generation,
      domain: startup.domain, nativeCleanup: 'confirmed' });
    process.exit(0);
  });
  stop.resume();
  const lines = createInterface({ input: process.stdin });
  lines.on('line', line => {
    const command = JSON.parse(line);
    const { id, generation, domain } = command;
    const exact = { id, generation, domain, incarnation: 'issuer-test' };
    if (command.op === 'hello') {
      reply({ ...exact, event: 'hello', permitId: '' });
    } else if (command.op === 'issue') {
      reply({ ...exact, event: 'permit', permitId: 'issuer-permit', expiryNs: command.expiryNs });
    } else if (command.permitId !== 'issuer-permit') {
      process.exit(3);
    } else if (command.op === 'release' && !spent) {
      spent = true;
      reply({ ...exact, permitId: command.permitId, event: 'sent', reason: 'pair-accepted',
        outcome: 'sent', sent: true, spent, videoAccepted: true, audioAccepted: true });
    } else if (command.op === 'retire' && spent) {
      reply({ ...exact, permitId: command.permitId, event: 'retired', outcome: 'sent', spent, teardowns: 1 });
      process.exit(0);
    } else {
      process.exit(3);
    }
  });
`;

function checkToken(binding, privileges) {
  const token = new AccessToken2();
  assert(token.from_string(binding.token));
  assert(token.verifySignature(certificate));
  assert.equal(String(token.appId), appId);
  assert.equal(token.services.length, 1);
  const [rtc] = token.services;
  assert(rtc instanceof ServiceRtc);
  assert.equal(String(rtc.__channel_name), binding.channel);
  assert.equal(String(rtc.__uid), String(binding.uid));
  assert(token.expire > 0 && token.expire <= 900);
  assert.deepEqual(Object.keys(rtc.__privileges).map(Number), privileges);
  assert(Object.values(rtc.__privileges).every(seconds => seconds === token.expire));
}

async function checkOwnedRoom(t, expiry) {
  const dataDir = await mkdtemp(join(tmpdir(), 'rtc-issuer-'));
  const readerExecutable = join(dataDir, 'reader');
  await writeFile(readerExecutable, '#!' + process.execPath + '\n' + readerScript, { mode: 0o700 });
  for (const name of ['AGORA_APP_ID', 'AGORA_APP_CERTIFICATE']) {
    const previous = process.env[name];
    process.env[name] = env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const options = { env: { ...env, DATA_DIR: dataDir },
    importVideo: async ({ output }) => { await writeFile(output, 'inert source'); return 15; } };
  let app;
  t.after(async () => {
    try { await app?.close(); }
    finally { await rm(dataDir, { recursive: true, force: true }); }
  });
  let clock = 1_000;
  const scopes = [];
  let input, publisher, publisherClosed;
  const wire = [];
  const expiryTimers = new Map();
  function rtcExpiryTimer(callback, delay) {
    const key = Symbol();
    expiryTimers.set(key, { at: clock + delay, callback });
    return () => expiryTimers.delete(key);
  }
  function advance(ms) {
    clock += ms;
    for (const [key, entry] of expiryTimers) {
      if (entry.at > clock) continue;
      expiryTimers.delete(key);
      entry.callback();
    }
  }
  const rtcRuntime = {
    clockNow: () => clock,
    acquirePublisher({ scope, generation }) {
      scopes.push(scope);
      return {
        sample: () => ({ domain, ns: BigInt(clock) * 1_000_000n }),
        publisherVideo: { width: 320, height: 180 },
        readerExecutable,
        launchPublisher(request, _cursor, { fd, env: childEnv }) {
          const file = fstatSync(fd);
          assert(file.isFile() && file.nlink === 0 && (file.mode & 0o777) === 0o600 && file.size <= 4096);
          // Positioned read leaves the inherited file offset available to the child.
          const bytes = Buffer.alloc(file.size);
          assert.equal(readSync(fd, bytes, 0, bytes.length, 0), bytes.length);
          input = JSON.parse(bytes);
          assert.equal(request.startup.generation, generation);
          assert.equal(request.roomId, scope.roomId);
          assert.equal(request.attempt, scope.attempt);
          const child = spawn(process.execPath, ['-e', publisherScript, JSON.stringify(request.startup)], {
            env: childEnv, stdio: ['pipe', 'ignore', 'ignore', 'pipe', 'pipe', 'ignore', 'pipe', fd, 'pipe'],
          });
          publisher = child;
          publisherClosed = once(child, 'close', { signal: AbortSignal.timeout(5000) });
          void publisherClosed.catch(() => {});
          createInterface({ input: child.stdio[6] }).on('line', line => wire.push(JSON.parse(line)));
          return child;
        },
      };
    },
  };

  await assert.rejects(startService({ ...options, env: { ...options.env, AGORA_APP_ID: undefined } }), /Agora signing configuration/);
  await assert.rejects(startService({ ...options, env: { ...options.env, AGORA_APP_CERTIFICATE: 'invalid' } }), /Agora signing configuration/);
  const selected = { ...options, env: { ...options.env, BILI_RTC_RUNTIME: 'owned' } };
  await assert.rejects(startService(selected), /owned RTC runtime/);
  await assert.rejects(startService({ ...selected, env: { ...selected.env, BILI_RTC_RUNTIME: 'unknown' }, rtcRuntime }), /owned RTC runtime/);
  await assert.rejects(startService({ ...selected, env: {
    ...selected.env, AGORA_APP_ID: undefined, AGORA_APP_CERTIFICATE: undefined,
  }, rtcRuntime }), /requires Agora signing configuration/);
  app = await startService({ ...options, env: { ...options.env, DATA_DIR: join(dataDir, 'default') }, rtcRuntime });
  const send = (path, body, cookie) => fetch(app.localOrigin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(cookie && { Cookie: cookie }),
      ...(body !== undefined && { Origin: app.origin, 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(2000),
  });
  const cookieOf = response => response.headers.get('set-cookie').split(';')[0];
  let host = cookieOf(await send('/api/session', { password }));
  const defaultRoom = await (await send('/api/rooms', { url }, host)).json();
  assert.equal(defaultRoom.delivery, undefined);
  assert.equal(scopes.length, 0);
  await app.close();
  if (expiry === 'empty') {
    app = await startServer({ password, dataDir, port: 0, now: () => clock, rtcExpiryTimer,
      importVideo: options.importVideo, rtc: configuredAgoraRtc(selected.env, rtcRuntime) });
  } else app = await startService({ ...selected, rtcRuntime });
  host = cookieOf(await send('/api/session', { password }));
  const room = await (await send('/api/rooms', { url }, host)).json();
  assert.equal(room.delivery, 'rtc');
  assert.equal(room.mediaUrl, null);
  const path = '/api/rooms/' + room.id;
  let readyRoom;
  for (let i = 0; i < 250 && readyRoom?.status !== 'ready'; i++) {
    readyRoom = await (await send(path, undefined, host)).json();
    if (readyRoom.status !== 'ready') await delay(10);
  }
  assert.equal(readyRoom?.status, 'ready');
  const joined = await send(path + '/join', { token: room.invitation.token });
  const visitor = cookieOf(joined), { requestId } = await joined.json();
  const hostPage = randomUUID(), visitorPage = randomUUID();
  const observe = async (role, playerId, cookie, fields = {}) => {
    const response = await send(path + '/playback', { role, playerId, action: 'observe', ...fields }, cookie);
    const body = await response.json();
    if (body.binding) assert.equal(response.headers.get('cache-control'), 'no-store');
    return body;
  };
  const noBinding = response => assert.equal(response.binding, undefined);
  noBinding(await observe('visitor', visitorPage, visitor));
  assert.equal(scopes.length, 0);
  assert.equal((await send(path + '/approve', { requestId, playerId: hostPage, startPlayback: true }, host)).status, 200);
  noBinding(await observe('host', randomUUID(), host));
  noBinding(await observe('visitor', visitorPage));
  noBinding(await observe('host', hostPage, visitor));
  let hostView;
  for (let i = 0; i < 250 && !hostView?.binding; i++) {
    hostView = await observe('host', hostPage, host, { channel: 'foreign', uid: 0, expiry: 100000 });
    if (!hostView.binding) await delay(10);
  }
  assert(hostView?.binding, 'expected owned binding; phase=' + hostView?.phase +
    ', acquired=' + scopes.length + ', fd-read=' + Boolean(input));
  const guestView = await observe('visitor', visitorPage, visitor);
  assert(guestView.binding);
  noBinding(await observe('visitor', randomUUID(), visitor));
  const h = hostView.binding.rtc, g = guestView.binding.rtc;
  assert.deepEqual(hostView.binding.scope, scopes[0]);
  assert.deepEqual(guestView.binding.scope, scopes[0]);
  assert.equal(scopes.length, 1);
  assert(input && input.appId === appId);
  assert.equal(h.channel, g.channel);
  assert.equal(h.channel, input.channel);
  assert.match(input.channel, /^bwp-[a-f0-9]{32}$/);
  assert.equal(h.publisher, Number(input.uid));
  assert.equal(g.publisher, h.publisher);
  assert([Number(input.uid), h.uid, g.uid].every(uid => Number.isInteger(uid) && uid > 0 && uid <= 0xffffffff));
  assert.equal(new Set([Number(input.uid), h.uid, g.uid]).size, 3);
  checkToken(h, [1]);
  checkToken(g, [1]);
  checkToken(input, [1, 2, 3, 4]);
  for (const view of [hostView, guestView]) {
    const wire = JSON.stringify(view);
    assert(!wire.includes(certificate) && !wire.includes(input.token));
  }
  const cached = await observe('host', hostPage, host);
  assert.deepEqual(cached.binding, hostView.binding);
  if (expiry === 'empty') {
    const ready = (role, playerId, cookie, view) => send(path + '/playback', {
      role, playerId, action: 'ready', scope: view.scope, proof: view.binding.proof, position: 0,
    }, cookie);
    assert.equal((await ready('host', hostPage, host, hostView)).status, 200);
    assert.equal((await ready('visitor', visitorPage, visitor, guestView)).status, 200);
    let live;
    for (let i = 0; i < 250 && !live; i++) {
      const state = await observe('host', hostPage, host);
      if (state.phase === 'released' && state.spent) live = state;
    }
    assert.ok(live);
    assert.equal(scopes.length, 1);

    advance(64_999);
    assert.equal((await (await send(path + '/join', undefined, visitor)).json()).state, 'approved');
    advance(1);
    await flush();
    assert.equal(publisher.exitCode, null);
    advance(64_998);
    await flush();
    assert.equal(publisher.exitCode, null);
    assert.equal(wire.some(row => row.event === 'retired'), false);
    advance(1);
    // No HTTP request drives the timer or the native teardown.
    assert.deepEqual(await publisherClosed, [0, null]);
    const retirement = wire.filter(row => row.event === 'retired');
    assert.equal(retirement.length, 1);
    assert.equal(retirement[0].permitId, wire.find(row => row.event === 'sent').permitId);
    assert.equal(retirement[0].teardowns, 1);
    assert.deepEqual(await (await send(path, undefined, host)).json(), { status: 'ended' });
    assert.deepEqual(await (await send(path + '/join', undefined, visitor)).json(), { state: 'ended' });
    return;
  }
  clock = 6_000; // Exclusive owner cutoff at equality.
  noBinding(await observe('host', hostPage, host));
  const expired = await send(path + '/playback', { role: 'visitor', playerId: visitorPage, action: 'ready',
    scope: guestView.scope, proof: guestView.binding.proof, position: 0 }, visitor);
  assert.equal(expired.status, 409);
  noBinding(await expired.json());
  assert.equal((await publisherClosed)[0], 0);
  assert.equal(scopes.length, 1);
}

test('service config issues authenticated audience and private publisher credentials for a single owned generation',
  t => checkOwnedRoom(t, 'cutoff'));
test('a continuously empty RTC room ends and retires its spent publisher without another request',
  t => checkOwnedRoom(t, 'empty'));
