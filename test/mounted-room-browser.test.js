import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { startServer } from '../src/server.js';

// Runs in the browser with the bundled SDK and a synthetic publisher.
async function installPublisher({ sdkUrl, publisher }) {
  const { AgoraRTC } = await import(sdkUrl);
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 90;
  const paint = canvas.getContext('2d');
  paint.fillStyle = 'red';
  function draw() {
    paint.fillRect(0, 0, canvas.width, canvas.height);
    if (paint.fillStyle === '#0000ff' && window.sampleSubtitles) {
      paint.save();
      paint.fillStyle = '#121932';
      paint.fillRect(0, 0, 160, 90);
      paint.fillStyle = '#f7da92';
      paint.beginPath();
      paint.arc(115, 29, 12, 0, Math.PI * 2);
      paint.fill();
      paint.fillStyle = '#33477c';
      paint.fillRect(0, 56, 160, 34);
      paint.fillStyle = 'white';
      paint.font = '5px sans-serif';
      paint.textAlign = 'center';
      paint.fillText('我们一起看完这部电影吧。', 80, 82);
      paint.restore();
    }
    requestAnimationFrame(draw);
  }
  draw();
  const [videoTrack] = canvas.captureStream(24).getVideoTracks();

  const context = new AudioContext();
  const tone = context.createOscillator();
  const gain = context.createGain();
  gain.gain.value = 0.02;
  const destination = context.createMediaStreamDestination();
  tone.connect(gain).connect(destination);
  tone.start();
  document.addEventListener('click', () => void context.resume(), { capture: true, once: true });
  const [audioTrack] = destination.stream.getAudioTracks();

  // Hold audio until the browser has presented a video frame on the waiting screen.
  const audioGate = Promise.withResolvers();
  const frames = {};
  function presented() {
    const quality = document.querySelector('#rtc-video').getVideoPlaybackQuality();
    return quality.totalVideoFrames - quality.droppedVideoFrames;
  }
  // Sample both boundaries in the page. A round trip to the test runner
  // could otherwise count a frame presented after Ready was sent.
  const send = window.fetch.bind(window);
  window.fetch = (url, options) => {
    if (String(url).endsWith('/playback') && JSON.parse(options.body).action === 'ready') {
      frames.ready ??= presented();
    }
    return send(url, options);
  };
  const user = { uid: publisher, hasVideo: true, hasAudio: true };
  const devices = { requests: [], sent: new Set(), peer: false };
  function marker(color, hz) {
    const c = document.createElement('canvas');
    c.width = 320;
    c.height = 240;
    const p = c.getContext('2d');
    let n = 0;
    function draw() {
      p.fillStyle = color;
      p.fillRect(0, 0, 320, 240);
      p.fillStyle = 'white';
      p.fillRect(n++ % 320, 150, 12, 12);
      requestAnimationFrame(draw);
    }
    draw();
    const target = context.createMediaStreamDestination();
    const oscillator = context.createOscillator();
    oscillator.frequency.value = hz;
    const level = context.createGain();
    oscillator.connect(level).connect(target);
    oscillator.start();
    return { video: c.captureStream(15).getVideoTracks()[0], audio: target.stream.getAudioTracks()[0], level, oscillator };
  }
  const self = marker('#b26830', 660);
  const peer = marker('#148578', 880);
  Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, writable: true, value: async request => {
    const kind = request.audio ? 'audio' : 'video';
    devices.requests.push(kind);
    if (devices.permission) await devices.permission.promise;
    return new MediaStream([self[kind].clone()]);
  } });
  const custom = ({ mediaStreamTrack }) => ({ track: mediaStreamTrack, close: () => mediaStreamTrack.stop() });
  AgoraRTC.createCustomAudioTrack = AgoraRTC.createCustomVideoTrack = custom;
  function participant() {
    const callbacks = {};
    const remote = { uid: 1 };
    devices.emit = (kind, on) => {
      remote[kind === 'audio' ? 'hasAudio' : 'hasVideo'] = on;
      callbacks[on ? 'user-published' : 'user-unpublished'](remote, kind);
    };
    return {
      remoteUsers: [remote],
      on(event, handler) { callbacks[event] = handler; },
      async join() { devices.connected = true; },
      async leave() { devices.connected = false; },
      async subscribe(user, kind) { user[kind + 'Track'] = { getMediaStreamTrack: () => peer[kind] }; },
      async publish(wrapper) { devices.sent.add(wrapper.track); },
      async unpublish(wrapper) { devices.sent.delete(wrapper.track); },
    };
  }
  AgoraRTC.createClient = options => options.mode === 'rtc' ? participant() : ({
    connectionState: 'CONNECTED', remoteUsers: [user],
    on() {}, off() {}, setClientRole() {}, leave() {},
    join(_app, _channel, _token, uid) { return uid; },
    async subscribe(remote, type) {
      if (type === 'audio') {
        await audioGate.promise;
        frames.audio = presented();
      }
      const track = type === 'video' ? videoTrack : audioTrack;
      remote[type + 'Track'] = { getMediaStreamTrack: () => track, stop: () => track.stop() };
    },
  });

  // The receiver owns a detached audio element. Keep its reference without
  // changing native stream assignment or the browser's play implementation.
  let audio;
  const createElement = document.createElement.bind(document);
  document.createElement = (...args) => {
    const element = createElement(...args);
    if (element instanceof HTMLAudioElement) {
      audio = element;
      document.createElement = createElement;
    }
    return element;
  };
  return {
    presented, frames, releaseAudio: audioGate.resolve,
    paint, context, audioTrack, videoTrack, devices, peer, self, get audio() { return audio; },
  };
}

test('mounted React Room presents changing video frames and plays the selected audio track', {
  timeout: 50_000,
}, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'watch-party-mounted-room-'));
  let app;
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await app?.close(); }
      finally { await rm(dataDir, { recursive: true, force: true }); }
    }
  });
  app = await startServer({ dataDir, port: 0 });
  const title = '海边的列车 · ' + 'BehindTheScenes'.repeat(8);
  const chrome = process.env.ROOM_BROWSER === 'chrome';
  browser = chrome ? await chromium.launch({ channel: 'chrome' }) : await webkit.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(8_000);
  await page.route('**/*', route => new URL(route.request().url()).origin === app.localOrigin
    ? route.continue() : route.abort());
  const roomId = randomUUID();
  const revision = randomUUID();
  const publication = randomUUID();
  const binding = randomUUID();
  const receiver = {
    scope: { roomId, attempt: 1, epoch: revision, version: 0, generation: publication },
    proof: randomUUID(), rtc: { publisher: 21, uid: 22 },
  };
  let downloading = true, confirmed = false;
  let phase = 'waiting';
  let position = 0;
  let controlRevision = randomUUID();
  const messages = [];
  let remote = false, terminal = false;
  await page.route(app.localOrigin + '/api/rooms/' + roomId + '/*', route => {
    const body = route.request().postDataJSON();
    const { action } = body;
    if (route.request().url().endsWith('/live')) {
      const channel = 'synthetic';
      return route.fulfill({ json: !remote ? { present: false } : { present: true, channel,
        ...(!body.channel && { grant: { channel, uid: 2 } }) } });
    }
    if (route.request().url().endsWith('/chat')) {
      if (body.text) messages.push({ ...body, id: messages.length + 1, role: 'guest' });
      return route.fulfill({ json: { messages: messages.filter(m => m.id > (body.after ?? 0)) } });
    }
    if (phase === 'parked') return route.fulfill({ json: {
      id: roomId, attempt: 1, role: 'guest', title, status: 'ready', recoveryPlan: 'original',
      presence: { host: true, guest: true },
      playback: { phase, revision, seats: { host: 'idle', guest: 'idle' }, savedPosition: position },
    } });
    if (terminal) return route.fulfill({ json: { role: 'guest', playbackTerminal: 'finished' } });
    if (['play', 'pause', 'seek'].includes(action)) {
      assert.equal(body.controlRevision, controlRevision);
      controlRevision = randomUUID();
      if (action === 'seek') position = body.position;
      else phase = action === 'pause' ? 'paused' : 'playing';
    }
    if (action === 'confirm') confirmed = true;
    if (confirmed && !downloading && phase === 'waiting') phase = 'receiving';
    if (action === 'ready') {
      assert.equal(body.binding, binding);
      assert.equal(body.publication, publication);
      assert.equal(body.revision, revision);
      assert.equal(body.proof, receiver.proof);
      phase = 'playing';
    }
    return route.fulfill({ json: {
      id: roomId, attempt: 1, role: 'guest', status: downloading ? 'downloading' : 'ready', binding, duration: 30, title,
      ...(downloading && { download: { kind: 'movie', receivedBytes: 544000000, totalBytes: 800000000, bytesPerSecond: 16000000 } }),
      presence: { host: remote, guest: true },
      playback: {
        phase, revision, publication, seats: { guest: confirmed ? 'confirmed' : 'idle', host: remote ? 'ready' : 'idle' },
        ...(['playing', 'paused'].includes(phase) && { control: { revision: controlRevision, position } }),
        ...(phase !== 'waiting' && { receiver, receiving: true }),
      },
    } });
  });
  await page.addInitScript(() => {
    window.earlyRequests = 0;
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, writable: true, value: async () => {
      window.earlyRequests++;
      throw new Error('Unexpected capture');
    } });
  });
  await page.goto(app.localOrigin + '/rooms/' + roomId);
  const start = page.getByRole('button', { name: '加入观看' });
  await start.waitFor();
  assert.equal(await page.evaluate(() => window.earlyRequests), 0);
  const assets = await readdir(new URL('../dist-local/assets/', import.meta.url));
  const rtcChunks = assets.filter(name => /^room-rtc-.*\.js$/.test(name));
  assert.equal(rtcChunks.length, 1, 'one bundled Room SDK');
  const source = await page.evaluateHandle(installPublisher, {
    sdkUrl: '/assets/' + rtcChunks[0], publisher: receiver.rtc.publisher,
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const composer = page.getByRole('textbox', { name: '房间消息' });
  const camera = page.locator('.cameras video');
  const snapshot = async name => {
    if (process.env.ROOM_SNAPSHOTS) await page.screenshot({ path: join(process.env.ROOM_SNAPSHOTS, name + '.png') });
  };
  const deviceBounds = async () => {
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    return Promise.all([/^(开|关)麦克风$/, /^(开|关)镜头$/, /^音量$/].map(name =>
      page.getByRole('button', { name }).boundingBox()));
  };
  const originalBounds = await deviceBounds();
  const waiting = new Map();
  async function waitingBounds(name) {
    for (const [width,height] of [[1440,900],[320,568],[390,844],[568,320],[844,390],[768,1024],[1280,800]]) {
      await page.setViewportSize({ width, height });
      const targets = await deviceBounds();
      assert.ok(targets.every(r => r && r.x >= 0 && r.y >= 0 && r.x + r.width <= width && r.y + r.height <= height));
      if (waiting.has(width)) assert.deepEqual(targets, waiting.get(width), name + ' at ' + width);
      else {
        waiting.set(width, targets);
        t.diagnostic(JSON.stringify({ width, height, waiting: targets }));
      }
      if (width === 568 && name === 'both') {
        await snapshot('small-wait');
        const ready = await start.boundingBox();
        const area = await page.locator('.composition').boundingBox();
        assert.ok(ready.height >= 44 && ready.y + ready.height <= area.y + area.height, 'show the entire preparation button');
      }
      if (name === 'both' && [768,844,320].includes(width)) await snapshot('wait-' + width);
      if (name === 'both') {
        for (const box of await camera.all()) {
          const rect = await box.boundingBox();
          assert.ok(rect.width > 0 && rect.height >= 44, 'usable camera preview at ' + width);
        }
      }
      if (width === 390) {
        assert.deepEqual(targets.map(r => [r.width, r.height, r.x - targets[0].x]), [[44,44,0],[44,44,51],[44,44,102]]);
        await snapshot('night-' + name);
      }
      if (width === 1440) await snapshot('waiting-' + name);
    }
  }
  await waitingBounds('off');
  await composer.fill('未发送的草稿');
  assert.equal(await camera.count(), 0);
  await snapshot('waiting');
  assert.deepEqual(await source.evaluate(s => s.devices.requests), []);
  const meter = page.getByRole('meter', { name: '麦克风输入电平' });
  const signal = enabled => page.waitForFunction(on => {
    const el = document.querySelector('[role="meter"]');
    return el && (Number(el.getAttribute('aria-valuenow')) > 0) === on;
  }, enabled);
  await source.evaluate(s => { s.self.level.gain.value = 0; });
  await button('开麦克风').focus();
  await button('开麦克风').press('Space');
  assert.equal(await button('关麦克风').getAttribute('aria-pressed'), 'true');
  assert.ok(await button('关麦克风').evaluate(el => el === document.activeElement));
  await button('关麦克风').waitFor();
  await meter.waitFor();
  assert.equal(await meter.count(), 1);
  await signal(false);
  const micButton = await button('关麦克风').boundingBox();
  const level = await meter.boundingBox();
  assert.ok(level.x >= micButton.x && level.y >= micButton.y &&
    level.x + level.width <= micButton.x + micButton.width && level.y + level.height <= micButton.y + micButton.height,
    'only the microphone button should contain the input level');
  await page.getByText('搭档入座后能听到你').waitFor();
  await waitingBounds('voice');
  await source.evaluate(s => { s.self.level.gain.value = 1; });
  await signal(true);
  assert.deepEqual(await deviceBounds(), originalBounds);
  assert.equal(await camera.count(), 0);
  await button('开镜头').click();
  await camera.waitFor();
  assert.deepEqual(await deviceBounds(), originalBounds, 'self-preview must not move device controls');
  await button('关麦克风').click();
  await button('开麦克风').waitFor();
  await meter.waitFor({ state: 'detached' });
  await page.getByText('搭档入座后能看到你').waitFor();
  await waitingBounds('self');
  await page.setViewportSize({ width: 390, height: 844 });
  await source.evaluate(s => { s.devices.permission = Promise.withResolvers(); });
  await button('开麦克风').click();
  await page.getByText('正在申请麦克风权限').waitFor();
  await source.evaluate(s => {
    s.devices.permission.reject(new Error('Denied'));
    delete s.devices.permission;
  });
  await page.getByText('麦克风不可用，请检查权限').waitFor();
  await page.getByText('搭档入座后能看到你').waitFor();
  assert.deepEqual(await deviceBounds(), waiting.get(390));
  await page.setViewportSize({ width: 1280, height: 800 });
  remote = true;
  await page.waitForFunction(s => s.devices.connected && s.devices.sent.size === 1, source);
  await source.evaluate(s => { s.devices.emit('audio', true); s.devices.emit('video', true); });
  await camera.nth(1).waitFor();
  assert.deepEqual(await deviceBounds(), originalBounds, 'partner video must not move device controls');
  await waitingBounds('both');
  const clickTarget = r => page.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
  await clickTarget(originalBounds[1]);
  await button('开镜头').waitFor();
  await waitingBounds('partner');
  await clickTarget(originalBounds[1]);
  await button('关镜头').waitFor();
  const preview = await camera.nth(1).elementHandle();
  remote = false;
  await camera.nth(1).waitFor({ state: 'detached' });
  await waitingBounds('alone-again');
  assert.ok(await preview.evaluate(el => el.isConnected && !el.paused));
  remote = true;
  await page.waitForFunction(s => s.devices.connected && s.devices.sent.size === 1, source);
  await source.evaluate(s => { s.devices.emit('audio', true); s.devices.emit('video', true); });
  await camera.nth(1).waitFor();
  assert.equal(confirmed, false);
  await start.click();
  await start.waitFor({ state: 'detached' });
  assert.ok(confirmed && phase === 'waiting');
  downloading = false;
  await page.locator('#status[data-status="ready"]').waitFor();
  await waitingBounds('ready');
  const video = page.locator('.room-presentation #rtc-video');
  await video.waitFor({ state: 'visible' });
  const player = await video.elementHandle();
  await page.waitForFunction(source => source.presented() > 0, source);
  assert.equal(phase, 'receiving');
  await source.evaluate(source => source.releaseAudio());
  await page.locator('#status[data-status="playing"]').waitFor();
  const frames = await source.evaluate(source => source.frames);
  assert.ok(frames.audio > 0, 'a video frame preceded audio');
  assert.ok(frames.ready > frames.audio, 'Ready requires a new presented frame after audio arrives');

  // Sample the mounted player's decoded pixels, then change the source marker.
  const frame = await page.evaluateHandle(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const sample = canvas.getContext('2d', { willReadFrequently: true });
    return (video, channel) => {
      if (video.readyState < 2) return false;
      sample.drawImage(video, 0, 0, 1, 1);
      const pixel = sample.getImageData(0, 0, 1, 1).data;
      return pixel[channel] > 180 && pixel[2 - channel] < 75;
    };
  });
  await page.waitForFunction(([sample, video]) => sample(video, 0), [frame, player]);
  const before = await video.evaluate(element => element.getVideoPlaybackQuality().totalVideoFrames);
  await source.evaluate(({ paint }) => { paint.fillStyle = 'blue'; });
  await page.waitForFunction(([sample, video, count]) =>
    video.getVideoPlaybackQuality().totalVideoFrames > count && sample(video, 2), [frame, player, before]);

  const playback = await page.evaluate(([source, video]) => ({
    displayedTrack: video.isConnected && video.srcObject?.getVideoTracks()[0] === source.videoTrack,
    selectedAudio: source.audio instanceof HTMLAudioElement &&
      source.audio.srcObject?.getAudioTracks()[0] === source.audioTrack,
    playingAudio: source.context.state === 'running' && source.audioTrack.readyState === 'live' &&
      source.audio?.paused === false && !source.audio.muted && source.audio.volume > 0,
  }), [source, player]);
  assert.deepEqual(playback, { displayedTrack: true, selectedAudio: true, playingAudio: true });
  assert.equal(await preview.evaluate(el => el.isConnected && !el.paused), true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await button('开麦克风').click();
  await page.waitForFunction(s => s.devices.sent.size === 2, source);
  await button('音量').click();
  await page.getByRole('slider', { name: '电影' }).fill('35');
  assert.deepEqual(await source.evaluate(s => [s.audio.volume, document.querySelector('audio').volume]), [0.35,1]);
  await page.getByRole('slider', { name: '人声' }).fill('60');
  assert.deepEqual(await source.evaluate(s => [s.audio.volume, document.querySelector('audio').volume]), [0.35,0.6]);
  await button('音量').click();
  await page.waitForFunction(s => document.querySelector('audio').srcObject?.getAudioTracks()[0] === s.peer.audio &&
    [...document.querySelectorAll('.cameras video')].every(el => el.readyState >= 2), source);
  const decoded = await page.evaluate(async s => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d');
    const colors = [...document.querySelectorAll('.cameras video')].map(el => {
      ctx.drawImage(el, 0, 0, 1, 1);
      const [r,g] = ctx.getImageData(0,0,1,1).data;
      return r > g ? 'self' : 'peer';
    });
    const tones = [s.audioTrack, document.querySelector('audio').srcObject.getAudioTracks()[0],
      [...s.devices.sent].find(t => t.kind === 'audio')].map(track => {
      const node = s.context.createMediaStreamSource(new MediaStream([track]));
      const analyser = s.context.createAnalyser();
      analyser.fftSize = 4096;
      node.connect(analyser);
      return { node, analyser };
    });
    await new Promise(resolve => setTimeout(resolve, 350));
    const peaks = tones.map(({ node, analyser }) => {
      const bins = new Float32Array(analyser.frequencyBinCount);
      analyser.getFloatFrequencyData(bins);
      node.disconnect();
      return Math.round(bins.indexOf(Math.max(...bins)) * s.context.sampleRate / analyser.fftSize);
    });
    window.sampleSubtitles = true;
    return { colors, peaks };
  }, source);
  t.diagnostic(JSON.stringify(decoded));
  assert.deepEqual(decoded.colors, ['peer', 'self']);
  assert.ok(decoded.peaks.every((hz,i) => Math.abs(hz - [440,880,660][i]) < 18));
  await signal(true);
  await source.evaluate(s => { s.self.level.gain.value = 0; });
  await signal(false);
  assert.deepEqual(await source.evaluate(s => s.devices.requests), ['audio', 'video', 'audio', 'video', 'audio']);
  const checkTiles = async (stacked, count = 2) => {
    await page.waitForFunction(n => document.querySelectorAll('.cameras video').length === n, count);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const boxes = await camera.evaluateAll(nodes => nodes.map(v => {
      const { x, y, width, height } = v.getBoundingClientRect();
      return { x, y, width, height, label: v.getAttribute('aria-label') };
    }));
    const movie = await video.boundingBox();
    for (const tile of boxes) {
      assert.ok(tile.width > 0 && tile.height > 0);
      assert.ok(tile.x >= movie.x + movie.width - 1 || tile.y >= movie.y + movie.height - 1);
    }
    if (count === 2) {
      assert.deepEqual(boxes.map(b => b.label), ['房主的画面', '我的画面']);
      assert.ok(stacked ? boxes[0].y < boxes[1].y : boxes[0].x < boxes[1].x);
    }
    if (count === 2) t.diagnostic(JSON.stringify({ movie, boxes }));
  };
  const expectedRequests = ['audio', 'video', 'audio', 'video', 'audio'];
  async function checkCameraToggleStability(name, stacked) {
    const targets = await deviceBounds();
    const width = (await video.boundingBox()).width;
    async function assertTilesAndControls(count) {
      await checkTiles(stacked, count);
      assert.deepEqual(await deviceBounds(), targets);
    }
    await clickTarget(targets[1]);
    await assertTilesAndControls(1);
    await source.evaluate(s => s.devices.emit('video', false));
    await assertTilesAndControls(0);
    const expanded = (await video.boundingBox()).width;
    if (stacked) assert.ok(expanded > width, 'the film reclaims the rail');
    await snapshot(name + '-off');
    await clickTarget(targets[0]);
    await button('开麦克风').waitFor();
    await source.evaluate(s => s.devices.emit('audio', false));
    await assertTilesAndControls(0);
    await clickTarget(targets[1]);
    await assertTilesAndControls(1);
    await source.evaluate(s => { s.devices.emit('audio', true); s.devices.emit('video', true); });
    await assertTilesAndControls(2);
    await clickTarget(targets[0]);
    await button('关麦克风').waitFor();
    await meter.waitFor();
    expectedRequests.push('video', 'audio');
    assert.deepEqual(await deviceBounds(), targets);
    assert.equal(phase, 'playing');
    t.diagnostic(JSON.stringify({ name, size: page.viewportSize(), targets, width, expanded }));
  }
  await checkTiles(false);
  await snapshot('desktop-open');
  await checkCameraToggleStability('desktop-open', false);
  await page.setViewportSize({ width: 1680, height: 1050 });
  await checkCameraToggleStability('wide', false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await button('收起聊天').click();
  await checkTiles(true);
  for (const text of ['第一条','第二条','第三条','第四条' + '🍿'.repeat(60)]) {
    messages.push({ role: 'host', text, id: messages.length + 1, clientId: randomUUID() });
    if (messages.length === 3) await page.locator('.live-lines p').nth(2).waitFor();
  }
  await page.locator('.live-lines p').last().filter({ hasText: messages.at(-1).text }).waitFor();
  assert.equal(await page.locator('.live-lines p').count(), 3);
  const lines = await page.locator('.live-lines').boundingBox();
  const film = await video.boundingBox();
  const bar = await page.locator('.player-bar').boundingBox();
  assert.ok(lines.y + lines.height < Math.min(bar.y, film.y + 0.82 * film.height));
  await page.waitForTimeout(1000);
  await snapshot('desktop-folded');
  await page.waitForFunction(() => document.querySelectorAll('.live-lines p').length === 1);
  await page.locator('.live-lines').waitFor({ state: 'detached' });
  await page.getByLabel('有新消息').waitFor();
  await checkCameraToggleStability('desktop-folded', true);
  await button('全屏').click();
  await button('退出全屏').waitFor();
  await checkTiles(true);
  await snapshot('desktop-full');
  await checkCameraToggleStability('desktop-full', true);
  await page.locator('.chat-switch').click();
  await checkTiles(false);
  const fullExit = await button('离开房间').boundingBox();
  const collapse = await button('收起聊天').boundingBox();
  assert.ok(fullExit.x + fullExit.width <= collapse.x, 'Leave must not cover the chat toggle in fullscreen');
  await checkCameraToggleStability('full-chat', false);
  assert.equal(await page.locator('.chat-log p').count(), 4);
  assert.equal(await page.locator('.chat-log p span').last().innerText(), messages.at(-1).text);
  await button('退出全屏').click();
  await button('全屏').waitFor();
  await page.locator('.chat-switch').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await checkTiles(false);
  await snapshot('portrait');
  await checkCameraToggleStability('portrait', false);
  async function checkPersistentChat(width, height) {
    await page.setViewportSize({ width, height });
    const devices = await deviceBounds();
    assert.deepEqual(devices, waiting.get(width), 'stable controls across opening and playback at ' + width);
    assert.equal(await button('收起聊天').count(), 0);
    assert.equal(await composer.inputValue(), '未发送的草稿');
    assert.equal(await composer.isVisible(), true);
    assert.ok((await page.getByRole('log').boundingBox()).height >= 52);
    await checkTiles(false);
    await snapshot('view-' + width);
  }
  async function checkFullscreenChat(width) {
    await button('全屏').click();
    await button('退出全屏').waitFor();
    assert.deepEqual(await deviceBounds(), waiting.get(width));
    assert.ok(await composer.isVisible());
    await snapshot('full-' + width);
    await button('退出全屏').click();
    await button('全屏').waitFor();
  }
  await checkPersistentChat(390, 844);
  const exit = await button('离开房间').boundingBox();
  assert.ok(exit.y + exit.height <= (await video.boundingBox()).y);
  await checkPersistentChat(320, 568);
  await checkPersistentChat(768, 1024);
  await checkFullscreenChat(768);
  await page.setViewportSize({ width: 390, height: 844 });
  await composer.focus();
  await page.setViewportSize({ width: 390, height: 535 });
  const keyboard = await composer.boundingBox();
  assert.ok(keyboard.y + keyboard.height <= 535);
  await snapshot('keyboard');
  await composer.blur();
  await page.setViewportSize({ width: 390, height: 844 });
  const disclosure = page.getByRole('button', { name: /查看完整片名/ });
  await disclosure.waitFor({ timeout: 3000 });
  const bounds = await video.boundingBox();
  await disclosure.click();
  const sheet = page.getByRole('dialog', { name: '完整片名' });
  assert.ok((await sheet.innerText()).includes(title));
  assert.deepEqual(await video.boundingBox(), bounds);
  await sheet.getByRole('button', { name: '关闭' }).click();
  assert.equal(await disclosure.evaluate(el => document.activeElement === el), true);
  await page.getByRole('button', { name: '隐藏播放控件' }).click();
  await page.setViewportSize({ width: 844, height: 390 });
  await page.getByRole('button', { name: '显示播放控件' }).click();
  await checkPersistentChat(568, 320);
  await checkPersistentChat(844, 390);
  await button('音量').click();
  assert.equal(await page.getByRole('slider', { name: '电影' }).inputValue(), '35');
  assert.equal(await page.getByRole('slider', { name: '人声' }).inputValue(), '60');
  const slider = await page.getByRole('slider', { name: '电影' }).boundingBox();
  const picture = await video.boundingBox();
  assert.ok(slider.x >= picture.x + picture.width && slider.y + slider.height <= (await composer.boundingBox()).y);
  await snapshot('landscape-volume');
  await button('音量').click();
  await checkFullscreenChat(844);
  await snapshot('landscape');
  await checkCameraToggleStability('landscape', false);
  const landscape = await deviceBounds();
  await button('关镜头').click();
  await checkTiles(false, 1);
  await source.evaluate(s => s.devices.emit('video', false));
  await checkTiles(false, 0);
  await snapshot('landscape-zero');
  assert.deepEqual(await deviceBounds(), landscape);
  assert.equal(await page.locator('.cameras').count(), 0);
  assert.equal(await source.evaluate(s => s.devices.sent.size), 1);
  assert.equal(await player.evaluate(video => video === document.querySelector('video')), true);
  assert.equal(await source.evaluate(({ audio }) => !audio.paused), true);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await page.locator('#status[data-status="paused"]').waitFor();
  await page.getByRole('button', { name: '跳转播放进度' }).click();
  await page.getByRole('slider').fill('12');
  await page.getByRole('button', { name: '跳到 00:12' }).click();
  await page.locator('.player-bar .time').filter({ hasText: '00:12' }).waitFor();
  await page.getByRole('button', { name: '继续播放', exact: true }).click();
  await page.locator('#status[data-status="playing"]').waitFor();
  assert.equal(await page.getByRole('button', { name: '结束房间' }).count(), 0);
  assert.equal(await composer.inputValue(), '未发送的草稿');
  assert.deepEqual(await source.evaluate(s => s.devices.requests), expectedRequests);
  assert.equal(await source.evaluate(s => [...s.devices.sent][0].readyState), 'live');
  const mic = await source.evaluateHandle(s => [...s.devices.sent][0]);
  phase = 'parked';
  await page.getByText(/播放已中断，等待房主发起续播/).waitFor();
  assert.equal(await composer.inputValue(), '未发送的草稿');
  await composer.press('Enter');
  await page.getByRole('log').getByText('未发送的草稿').waitFor();
  assert.ok(await source.evaluate(s => s.devices.connected && s.devices.sent.size === 1));
  assert.ok(await mic.evaluate(track => track.readyState === 'live'));
  assert.deepEqual(await source.evaluate(s => s.devices.requests), expectedRequests);
  phase = 'playing';
  terminal = true;
  await page.locator('#status[data-status="finished"]').waitFor();
  assert.equal(await composer.count(), 0);
  assert.equal(await source.evaluate(s => [...s.devices.sent].every(t => t.readyState === 'ended')), true);
  t.diagnostic(`${chrome ? 'Chrome' : 'WebKit'} ${browser.version()} presented frames at audio and Ready: ${frames.audio} → ${frames.ready}.`);
});
