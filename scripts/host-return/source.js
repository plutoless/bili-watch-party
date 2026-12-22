import { bufferedRanges, positionPlayer } from './position.js';

export function createSourceVideoTrack(sdk, mediaStreamTrack) {
  // Web SDK 4.24.2 reads the 720p_2 fields directly for custom tracks.
  return sdk.createCustomVideoTrack({
    mediaStreamTrack, optimizationMode: 'detail', width: 1280, height: 720, frameRate: 30, bitrateMin: 120, bitrateMax: 2000,
  });
}

// One browser media clock feeds both tracks. No speaker connection and no local preview.
export async function loadSource(file, sdk, lost, onNaturalEnd) {
  const player = document.createElement('video');
  player.playsInline = true;
  player.preload = 'auto';
  const remote = typeof file === 'string';
  if (remote) {
    if (URL.parse(file)?.protocol !== 'https:') throw Error('Expected HTTPS media');
    player.crossOrigin = 'anonymous';
  }
  const url = remote ? file : URL.createObjectURL(file);
  let loadTimeout;
  const loaded = new Promise((resolve, reject) => {
    if (remote) loadTimeout = setTimeout(() => reject(Error('Remote input timed out')), 30000);
    player.onloadeddata = resolve;
    player.onerror = () => reject(Error('Cannot decode input'));
  });
  function unload() {
    player.onerror = null;
    player.removeAttribute('src');
    player.load();
    if (!remote) URL.revokeObjectURL(url);
  }
  try {
    player.src = url;
    await loaded;
    if (!Number.isFinite(player.duration) || player.duration < 106 || !player.videoWidth) throw Error('Incomplete input');
  } catch (error) {
    unload();
    throw error;
  } finally {
    clearTimeout(loadTimeout);
    player.onloadeddata = null;
  }
  const surface = document.createElement('canvas');
  surface.width = player.videoWidth;
  surface.height = player.videoHeight;
  const draw = surface.getContext('2d', { alpha: false });
  const audio = new AudioContext({ sampleRate: 48000 });
  const stream = audio.createMediaStreamDestination();
  const gate = audio.createGain();
  gate.gain.value = 0;
  const input = audio.createMediaElementSource(player);
  input.connect(gate).connect(stream);
  const video = surface.captureStream(30);
  const client = sdk.createClient({ mode: 'live', codec: 'h264' });
  const tracks = [];
  let closed = false, active = false, frame, joined = false, joining;
  function check() { if (closed) throw Error('Retired source'); }
  const fail = () => { if (!closed) lost(); };
  client.on('connection-state-change', state => {
    if (joined && state !== 'CONNECTED') fail();
  });
  client.on('token-privilege-did-expire', fail);
  player.onerror = fail;
  const neutral = setInterval(() => {
    draw.fillRect(0, 0, surface.width, surface.height);
  }, 40);
  const lifetime = new AbortController();
  let resetRequired = false;
  let observationEnded = false, cutoff;
  // In the controls case the file itself ends. Keep the RTC tracks alive
  // for observation and never turn source EOF into a Room completion receipt.
  player.onended = () => {
    if (closed) return;
    if (!onNaturalEnd) return fail();
    active = false;
    observationEnded = true;
    onNaturalEnd(player.currentTime);
  };
  function checkCutoff() {
    if (!active || closed || onNaturalEnd) return;
    const remaining = 106 - player.currentTime;
    if (remaining > 0) {
      cutoff = setTimeout(checkCutoff, Math.ceil(remaining * 1000));
      return;
    }
    pause();
    observationEnded = true;
  }
  function present() {
    if (!active || closed) return;
    if (!onNaturalEnd && player.currentTime >= 106) return checkCutoff();
    draw.drawImage(player, 0, 0);
    frame = player.requestVideoFrameCallback(present);
  }
  function pause() {
    if (active) resetRequired = true;
    clearTimeout(cutoff);
    active = false;
    gate.gain.value = 0;
    player.pause();
    // Closing the Web Audio gate alone leaves stale dialogue in WebKit.
    player.muted = true;
    player.cancelVideoFrameCallback(frame);
  }
  return {
    prime() {
      const running = audio.resume();
      const primed = player.play();
      player.pause();
      return Promise.all([running, primed.catch(e => { if (e.name !== 'AbortError') throw e; })]);
    },
    get observationEnded() { return observationEnded; },
    get buffered() { return bufferedRanges(player); },
    get position() { return player.currentTime; },
    async publish({ app, channel, uid, token }) {
      check();
      const audioTrack = sdk.createCustomAudioTrack({ mediaStreamTrack: stream.stream.getAudioTracks()[0],
        encoderConfig: 'music_standard' });
      tracks.push(audioTrack);
      tracks.push(createSourceVideoTrack(sdk, video.getVideoTracks()[0]));
      await client.setClientRole('host');
      check();
      joining = client.join(app, channel, token, uid);
      if (await joining !== uid) throw Error('Publisher join failed');
      joined = true;
      check();
      await client.publish(tracks);
      check();
      if (audio.state !== 'running' || tracks.some(t => t.getMediaStreamTrack().readyState !== 'live')) {
        throw Error('Tracks unavailable');
      }
    },
    renew: token => client.renewToken(token),
    async play() {
      check();
      if (observationEnded || player.currentTime >= 106) throw Error('Observation complete');
      clearInterval(neutral);
      if (resetRequired) {
        await positionPlayer(player, player.currentTime, true, lifetime.signal);
        check();
        resetRequired = false;
      }
      player.muted = false;
      await player.play();
      check();
      active = true;
      checkCutoff();
      if (observationEnded) return;
      gate.gain.value = 1;
      present();
    },
    pause,
    async seek(target) {
      check();
      await positionPlayer(player, target, resetRequired, lifetime.signal);
      resetRequired = false;
      check();
      draw.drawImage(player, 0, 0);
    },
    async close() {
      closed = true;
      lifetime.abort();
      clearInterval(neutral);
      pause();
      unload();
      for (const track of tracks) { track.stop(); track.close(); }
      for (const track of [...video.getTracks(), ...stream.stream.getTracks()]) track.stop();
      input.disconnect();
      gate.disconnect();
      await audio.close();
      await joining?.catch(() => {});
      await client.leave();
    },
  };
}
