import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { webkit } from 'playwright';
import { startServer } from '../src/server.js';

// Runs in the browser. Only the bundled SDK's client factory is replaced.
async function installPublisher({ sdkUrl, publisher }) {
  const { AgoraRTC } = await import(sdkUrl);
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 90;
  const paint = canvas.getContext('2d');
  paint.fillStyle = 'red';
  function draw() {
    paint.fillRect(0, 0, canvas.width, canvas.height);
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

  const user = { uid: publisher, hasVideo: true, hasAudio: true };
  AgoraRTC.createClient = () => ({
    connectionState: 'CONNECTED', remoteUsers: [user],
    on() {}, off() {}, setClientRole() {}, leave() {},
    join(_app, _channel, _token, uid) { return uid; },
    subscribe(remote, type) {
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
  return { paint, context, audioTrack, videoTrack, get audio() { return audio; } };
}

test('mounted React Room presents changing video frames and plays the selected audio track', {
  timeout: 30_000,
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
  browser = await webkit.launch();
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
  let phase = 'waiting';
  let position = 0;
  let controlRevision = randomUUID();
  await page.route(app.localOrigin + '/api/rooms/' + roomId + '/*', route => {
    const body = route.request().postDataJSON();
    const { action } = body;
    if (['play', 'pause', 'seek'].includes(action)) {
      assert.equal(body.controlRevision, controlRevision);
      controlRevision = randomUUID();
      if (action === 'seek') position = body.position;
      else phase = action === 'pause' ? 'paused' : 'playing';
    }
    if (action === 'confirm') phase = 'receiving';
    if (action === 'ready') phase = 'playing';
    return route.fulfill({ json: {
      id: roomId, attempt: 1, role: 'guest', status: 'ready', binding, duration: 30, title: 'Synthetic film',
      presence: { host: true, guest: true },
      playback: {
        phase, revision, publication, seats: { guest: phase === 'waiting' ? 'idle' : 'confirmed', host: 'ready' },
        ...(['playing', 'paused'].includes(phase) && { control: { revision: controlRevision, position } }),
        ...(phase !== 'waiting' && { receiver, receiving: true }),
      },
    } });
  });
  await page.goto(app.localOrigin + '/rooms/' + roomId);
  const start = page.getByRole('button', { name: '加入观看' });
  await start.waitFor();
  const assets = await readdir(new URL('../dist-local/assets/', import.meta.url));
  const rtcChunks = assets.filter(name => /^room-rtc-.*\.js$/.test(name));
  assert.equal(rtcChunks.length, 1, 'one bundled Room SDK');
  const source = await page.evaluateHandle(installPublisher, {
    sdkUrl: '/assets/' + rtcChunks[0], publisher: receiver.rtc.publisher,
  });
  await start.click();
  const video = page.locator('.room-presentation #rtc-video');
  await video.waitFor({ state: 'visible' });
  await page.locator('#status[data-status="playing"]').waitFor();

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
  const player = await video.elementHandle();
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
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '隐藏播放控件' }).click();
  await page.setViewportSize({ width: 844, height: 390 });
  await page.getByRole('button', { name: '显示播放控件' }).click();
  assert.equal(await player.evaluate(video => video === document.querySelector('video')), true);
  assert.equal(await source.evaluate(({ audio }) => !audio.paused), true);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await page.locator('#status[data-status="paused"]').waitFor();
  await page.getByRole('button', { name: '跳转播放进度' }).click();
  await page.getByRole('slider').fill('12');
  await page.getByRole('button', { name: '跳到 00:12' }).click();
  await page.locator('.player-bar .time').filter({ hasText: '00:12' }).waitFor();
  await page.getByRole('button', { name: '播放', exact: true }).click();
  await page.locator('#status[data-status="playing"]').waitFor();
  assert.equal(await page.getByRole('button', { name: '结束房间' }).count(), 0);
  t.diagnostic('Desktop WebKit ' + browser.version() + ': mounted video advanced from red to blue; receiver audio element played the generated track.');
});
