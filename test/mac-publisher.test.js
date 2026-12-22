import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { createRoomOpening } from '../src/room-opening.js';

function opening(t, media, id = 'room', options = {}) {
  let now = 0;
  const room = createRoomOpening(id, {
    media,
    room: () => ({ attempt: 1, status: 'ready', duration: 180 }),
    source: () => ({ duration: 180 }),
    seatCurrent: (role, seat) => role === seat,
    now: () => now,
    monotonic: () => now,
    saveTerminal() {},
    ...options,
  });
  t.after(() => room.close());
  const view = (role = 'host') => room.observe(role, role);
  function command(role, action, fields = {}) {
    assert.ok(room.command(role, role, { action, revision: view(role).revision, ...fields }));
  }
  for (const role of ['host', 'guest']) command(role, 'confirm');
  return {
    room,
    view,
    command,
    advance: (ms) => {
      now += ms;
    },
  };
}

test('Waiting for the Mac does not spend the receiver deadline or launch a local publisher', async (t) => {
  const ready = Promise.withResolvers();
  const starts = [];
  const a = opening(t, {
    stage({ changed }) {
      changed({ state: 'offline' });
      return ready.promise;
    },
    prepare(input) {
      starts.push(input.remainingMs);
      return {
        prepared: new Promise(() => {}),
        async retire() {
          return true;
        },
      };
    },
  });
  a.advance(60000);
  assert.deepEqual(a.view().macWait, { state: 'offline' });
  assert.deepEqual(starts, []);
  ready.resolve({ duration: 180 });
  await turn();
  assert.deepEqual(starts, [10000]);
  assert.equal(a.view().macWait, undefined);
});

test('Mac staging keeps private media local, checks bytes and removes a rejected file', async (t) => {
  const { stageMovie } = await import('../src/mac/stage.js');
  const { mkdtemp, readFile, readdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(tmpdir() + '/mac-stage-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const url = 'https://storage.invalid/bucket/bwp/private-sources/v1/BV0000000000/1/file.mp4?auth=test';
  const input = {
    root,
    origin: 'https://storage.invalid',
    signal: new AbortController().signal,
    read: async () => url,
    size: 3,
    digest: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    fetch: async () => new Response('abc'),
  };
  await assert.rejects(stageMovie({ ...input, digest: '0'.repeat(64) }));
  await assert.rejects(stageMovie({ ...input, size: 2 }));
  await assert.rejects(stageMovie({ ...input, origin: 'https://other.invalid' }));
  assert.deepEqual(await readdir(root), []);
  let reads = 0;
  const file = await stageMovie({
    ...input,
    fetch: async () => (++reads === 1 ? new Response(null, { status: 403 }) : new Response('abc')),
  });
  assert.equal(await readFile(file.path, 'utf8'), 'abc');
  assert.equal(reads, 2);
  await file.close();
  assert.deepEqual(await readdir(root), []);
});

test('The Mac connection correlates out-of-order replies and rejects unanswered calls on loss', async () => {
  const { connection } = await import('../src/mac/wire.js');
  const sent = [];
  const wire = connection(
    (value) => sent.push(value),
    () => {},
  );
  const first = wire.call('job', 'stage');
  const second = wire.call('job', 'prepare');
  wire.receive({ job: 'old', reply: 2, value: 'stale' });
  wire.receive({ job: 'job', reply: 2, value: 'ready' });
  assert.equal(await second, 'ready');
  wire.close();
  await assert.rejects(first);
  assert.equal(sent.length, 2);
});

test('A paused or retired does not block B seeking, playing or keeping its own film', async (t) => {
  const { createMacPublisher } = await import('../src/mac/bridge.js');
  const { createRtcMedia } = await import('../src/rtc-media.js');
  const { workerSession } = await import('../src/mac/session.js');
  const { connection } = await import('../src/mac/wire.js');
  const live = new Set(),
    calls = [];
  const agora = {
    clockNow: () => 0,
    acquirePublisher({ remote }) {
      assert.equal(remote, true);
      return {
        publisherGrant: () => ({}),
        credentialsCurrent: () => true,
        audience: () => ({}),
        credentialRemainingMs: () => 30000,
      };
    },
  };
  const publisher = createMacPublisher({ agora, key: 'a'.repeat(48), store: { signRead: (key) => key } });
  const media = createRtcMedia(agora, { publisher });
  const worker = workerSession({
    async stage({ read }) {
      const path = await read();
      live.add(path);
      return { path, close: async () => live.delete(path) };
    },
    prepare({ scope, path }) {
      assert.equal(path, scope.roomId);
      return {
        prepared: Promise.resolve(),
        release: async (grant) => grant.dispatch() && { scope },
        controls: {
          completion: new Promise(() => {}),
          acknowledgeSeek() {},
          execute: async (op) => {
            calls.push([path, op.action]);
            return { operation: op, outcome: 'applied', playing: op.playing, position: op.position ?? 2 };
          },
        },
        retire: async () => true,
      };
    },
    clock: () => 0,
    call: (...args) => remote.call(...args),
  });
  const remote = connection((data) => queueMicrotask(() => server.receive(data)), worker.handle);
  const server = publisher.connect((data) => queueMicrotask(() => remote.receive(data)));
  t.after(() => {
    server.close();
    remote.close();
    worker.close();
  });
  const start = async (roomId) => {
    const stop = new AbortController();
    const input = {
      roomId,
      attempt: 1,
      revision: 'r',
      signal: stop.signal,
      changed() {},
      source: () => ({ key: roomId, size: 8, digest: 'a'.repeat(64), duration: 120 }),
    };
    const source = await media.stage(input);
    const pub = media.prepare({ ...input, source, isCurrent: () => true, onLoss: assert.fail });
    await pub.prepared;
    assert.equal(
      await pub.release(
        () => true,
        () => true,
      ),
      true,
    );
    return {
      pub,
      async act(action, position) {
        const operation = {
          roomId,
          action,
          position,
          commandId: action,
          revision: 'r',
          playing: action !== 'pause',
          publication: pub.id,
        };
        const result = await pub.controls.execute(operation, () => true);
        assert.equal(result.operation, operation);
        assert.equal(result.outcome, 'applied');
        if (action === 'seek') pub.controls.acknowledgeSeek(operation);
        return result.position;
      },
    };
  };
  const [a, b] = await Promise.all(['A', 'B'].map(start));
  await a.act('pause');
  assert.equal(await b.act('seek', 80), 80);
  assert.equal(await a.pub.retire(false), true);
  assert.deepEqual([...live], ['B']);
  assert.deepEqual(calls, [
    ['A', 'pause'],
    ['B', 'seek'],
  ]);
  assert.equal(await b.pub.retire(false), true);
  assert.equal(live.size, 0);
});

test('Cancel while staging cannot revive a Room from a delayed Mac receipt', async (t) => {
  const delayed = Promise.withResolvers();
  let signal,
    starts = 0;
  const a = opening(t, {
    stage(input) {
      signal = input.signal;
      return delayed.promise;
    },
    prepare() {
      starts++;
    },
  });
  a.command('host', 'cancel');
  assert.ok(signal.aborted);
  delayed.resolve({ duration: 180 });
  await turn();
  assert.equal(starts, 0);
  assert.equal(a.view().seats.host, 'idle');
});

test('Mac access stays private, uses real short-lived grants and never launches a VPS transport', async () => {
  const { configuredAgoraRtc, mediaProcessEnv } = await import('../src/agora-rtc.js');
  const { configuredPrivateStore } = await import('../src/private-store.js');
  const env = {
    BILI_RTC_RUNTIME: 'owned',
    AGORA_APP_ID: '1'.repeat(32),
    AGORA_APP_CERTIFICATE: '2'.repeat(32),
    MAC_PUBLISHER_KEY: 'x'.repeat(48),
    PRIVATE_SOURCE_S3_ENDPOINT: 'https://storage.invalid',
    PRIVATE_SOURCE_S3_BUCKET: 'private-films',
    PRIVATE_SOURCE_S3_ACCESS_KEY_ID: 'test',
    PRIVATE_SOURCE_S3_SECRET_ACCESS_KEY: 'fixture',
  };
  const store = configuredPrivateStore(env);
  const key = 'bwp/private-sources/v1/BV0123456789/1/01234567-1234-1234-1234-123456789012.mp4';
  const url = new URL(await store.signRead(key));
  assert.equal(url.pathname, '/private-films/' + key);
  assert.equal(url.searchParams.get('X-Amz-Expires'), '240');
  assert.throws(() => store.signRead('../other'));
  store.close();
  assert.equal(mediaProcessEnv(env).MAC_PUBLISHER_KEY, undefined);
  const agora = configuredAgoraRtc(env, { clockNow: () => 1, acquirePublisher: assert.fail });
  const signer = agora.acquirePublisher({ remote: true, isCurrent: () => true });
  const permit = signer.publisherGrant();
  assert.deepEqual(Object.keys(permit).sort(), ['appId', 'channel', 'token', 'uid']);
  assert.equal(signer.audience('host', () => true).channel, permit.channel);
  assert.throws(() => signer.publisherGrant());
  await assert.rejects(signer.renewPublisher(new AbortController().signal, async () => false));
});

test('Mac gateway authenticates a single outbound worker and fences a stale socket', async (t) => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const { createMacPublisher } = await import('../src/mac/bridge.js');
  const { macManifest } = await import('../src/rtc-runtime.js');
  const key = 'a'.repeat(43);
  const publisher = createMacPublisher({ agora: { clockNow: Date.now }, store: { signRead() {} }, key });
  const http = createServer();
  publisher.attach(http);
  t.after(() => {
    publisher.close();
    http.close();
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  async function connect(value) {
    const ws = new WebSocket('ws://127.0.0.1:' + http.address().port + '/api/mac-publisher');
    await once(ws, 'open');
    const response = Promise.race([
      once(ws, 'message').then(([event]) => JSON.parse(event.data)),
      once(ws, 'close').then(() => false),
    ]);
    ws.send(JSON.stringify({ key: value, runtime: macManifest }));
    return { ws, response: await response };
  }
  assert.equal((await connect('b'.repeat(43))).response, false);
  const a = await connect(key);
  assert.equal(a.response.accepted, true);
  assert.equal((await connect(key)).response, false);
  a.ws.close();
  await once(a.ws, 'close');
  const b = await connect(key);
  assert.equal(b.response.accepted, true);
  b.ws.close();
});

async function isolatedWorker(t) {
  const { workerSession } = await import('../src/mac/session.js');
  let time = 0;
  const receipts = new Map();
  const calls = [];
  const ended = Promise.withResolvers();
  const config = {
    clock: () => time,
    receipts,
    call: async () => true,
    stage: async () => ({
      path: 'film',
      async close() {
        calls.push('closed');
      },
    }),
    prepare: ({ scope }) => ({
      prepared: Promise.resolve(),
      async release(grant) {
        calls.push('release');
        return grant.dispatch() && { scope };
      },
      async retire() {
        calls.push('retire');
        return true;
      },
      controls: {
        completion: ended.promise,
        execute: async (operation) => {
          calls.push(operation.action);
          return { operation, outcome: 'applied', position: 12, playing: operation.playing };
        },
      },
    }),
  };
  const worker = workerSession(config);
  t.after(() => worker.close());
  const command = (op, data) => worker.handle('job', op, data);
  await command('stage', {});
  const prepare = () => command('prepare', { scope: { generation: 'pub', roomId: 'room' }, budget: 3000 });
  return {
    command,
    prepare,
    calls,
    advance: (ms) => {
      time += ms;
    },
    disconnect: worker.close,
    reconnect: () => workerSession(config),
  };
}

test('Delayed preparation and a sleeping sender cannot use a fresh opening budget on receipt', async (t) => {
  const w = await isolatedWorker(t);
  w.advance(3001);
  await assert.rejects(w.prepare());
  assert.deepEqual(w.calls, []);
});

test('Release is single-use and a retried Pause cannot control a different timeline', async (t) => {
  const w = await isolatedWorker(t);
  await w.prepare();
  await w.command('release', { budget: 1000 });
  await assert.rejects(w.command('release', { budget: 1000 }));
  const pause = { commandId: 'command', action: 'pause', playing: false };
  const a = await w.command('control', pause);
  assert.deepEqual(await w.command('control', pause), a);
  await assert.rejects(w.command('control', { ...pause, action: 'play' }));
  assert.deepEqual(w.calls, ['release', 'pause']);
  w.advance(6001);
  await assert.rejects(w.command('control', { commandId: 'new', action: 'play' }));
  await w.disconnect();
  const next = w.reconnect();
  assert.equal(await next.handle('other', 'retire'), false);
  assert.equal(await next.handle('job', 'retire'), true);
  await assert.rejects(next.handle('job', 'control', pause));
  assert.deepEqual(w.calls, ['release', 'pause', 'retire', 'closed']);
});

test('A missing receipt expires only its own request', async () => {
  const { connection } = await import('../src/mac/wire.js');
  const wire = connection(
    () => {},
    () => {},
  );
  await assert.rejects(wire.call('job', 'release', {}, 5));
  await wire.receive({ job: 'job', reply: 1, value: 'too late' });
  const next = wire.call('job', 'retire');
  await wire.receive({ job: 'job', reply: 2, value: true });
  assert.equal(await next, true);
  wire.close();
});

for (const action of ['pause', 'seek']) {
  test('Mac loss during ' + action + ' uses the last safe timeline and requires both seats again', async (t) => {
    const saved = [],
      starts = [];
    let lose;
    const media = {
      stage: async () => ({ duration: 180 }),
      prepare({ onLoss, startPosition }) {
        starts.push(startPosition);
        lose = onLoss;
        return {
          id: 'pub',
          prepared: Promise.resolve(),
          bind: (role) => ({ proof: role }),
          verify: (r, b, p) => b.proof === p,
          release: async (eligible, dispatch) => eligible() && dispatch(),
          controls: {
            checkpoint: () => ({ position: 14, publication: 'pub' }),
            completion: new Promise(() => {}),
            execute: async (operation) =>
              action === 'seek'
                ? new Promise(() => {})
                : { operation, outcome: 'applied', position: 16, playing: false },
          },
          retire: async () => true,
          resourcesClosed: () => true,
        };
      },
    };
    const a = opening(t, media, 'room', { interruptPlayback: (_path, position) => saved.push(position) });
    await turn();
    for (const role of ['host', 'guest'])
      a.command(role, 'ready', { publication: 'pub', proof: role, sequence: 1 });
    await turn();
    const playing = a.view();
    assert.equal(playing.phase, 'playing');
    assert.ok(
      a.room.control('guest', 'guest', {
        action,
        position: action === 'seek' ? 99 : undefined,
        publication: 'pub',
        controlRevision: playing.control.revision,
        commandId: 'one',
      }),
    );
    await turn();
    lose();
    await turn();
    assert.deepEqual(saved, [action === 'pause' ? 16 : 0]);
    assert.equal(a.view().phase, 'parked');
    a.command('host', 'resume');
    await turn();
    assert.deepEqual(starts, [0]);
    a.command('guest', 'confirm');
    await turn();
    assert.deepEqual(starts, [0, saved[0]]);
  });
}

test('A stale seat withdraws its pending Mac reservation', async (t) => {
  let current = true,
    signal;
  const a = opening(
    t,
    {
      stage(input) {
        signal = input.signal;
        return new Promise(() => {});
      },
    },
    'room',
    { seatCurrent: () => current },
  );
  current = false;
  a.room.refresh();
  assert.equal(signal.aborted, true);
});

test('The original Resume deadline continues to run while the Mac is offline', async (t) => {
  let now = 10,
    signal;
  const room = createRoomOpening('r', {
    media: {
      stage(input) {
        signal = input.signal;
        return new Promise(() => {});
      },
    },
    room: () => ({ attempt: 1, status: 'ready', duration: 120 }),
    parkedRoom: { position: 37, stoppedAt: 0 },
    source: () => ({}),
    seatCurrent: () => true,
    now: () => now,
    monotonic: () => now,
  });
  t.after(() => room.close());
  const view = () => room.observe('host', 'host');
  assert.ok(room.command('host', 'host', { action: 'resume', revision: view().revision }));
  assert.ok(room.command('guest', 'guest', { action: 'confirm', revision: view().revision }));
  now = 86400000;
  assert.equal(view().phase, 'expired');
  assert.equal(signal.aborted, true);
});
