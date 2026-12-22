const kinds = ['audio', 'video'];
const constraints = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  video: { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 12, max: 15 } },
};

// Local consent and the preview belong to the page. Only clones cross the
// transport boundary, so retiring a channel never reopens a device.
export function createSharing({ capture = c => navigator.mediaDevices.getUserMedia(c), load, exchange, change }) {
  const local = {}, pending = {}, remote = {};
  let current, retired, closed = false, polling = false, watchdog, error = '', status = '';
  let alone = false;
  function report() {
    const notice = alone && (local.audio || local.video) ? '搭档入座后能' +
      (local.video && local.audio ? '看到和听到你' : local.video ? '看到你' : '听到你') : '';
    change({ ...local, pending: { ...pending }, remote: { ...remote }, error, status: status || notice });
  }
  function silence(session, kind) {
    const track = session?.published[kind];
    if (!track) return;
    delete session.published[kind];
    track.copy.stop();
    session.work = session.work.then(async () => {
      try { await session.client.unpublish(track.sdk); } catch { /* Already left. */ }
      track.sdk.close();
    });
  }
  function disconnect() {
    clearTimeout(watchdog);
    const session = current;
    current = undefined;
    for (const kind of kinds) {
      delete remote[kind];
      silence(session, kind);
    }
    // Outbound clones have already stopped, and no old callback can attach.
    if (session?.client) return Promise.resolve(session.client.leave()).catch(() => {});
  }
  function close() {
    closed = true;
    disconnect();
    for (const kind of kinds) {
      delete pending[kind];
      local[kind]?.stop();
      delete local[kind];
    }
    status = error = '';
    report();
  }
  function publish(session, kind) {
    const source = local[kind];
    if (!source || !session?.joined || session.published[kind]) return;
    session.work = session.work.then(async () => {
      if (current !== session || source !== local[kind] || session.published[kind]) return;
      const copy = source.clone();
      try {
        const sdk = kind === 'audio' ? session.sdk.createCustomAudioTrack({ mediaStreamTrack: copy }) :
          session.sdk.createCustomVideoTrack({ mediaStreamTrack: copy, encoderConfig: '240p_1', optimizationMode: 'motion' });
        session.published[kind] = { copy, sdk };
        await session.client.publish(sdk);
      } catch {
        copy.stop();
        if (current !== session || source !== local[kind]) return;
        silence(session, kind);
        error = kind === 'video' ? '画面暂时发不出去，请重新开镜头' : '声音暂时发不出去，请重新开麦';
        report();
      }
    });
  }
  async function toggle(kind) {
    if (closed) return;
    error = '';
    if (local[kind] || pending[kind]) {
      delete pending[kind];
      local[kind]?.stop();
      delete local[kind];
      silence(current, kind);
      report();
      return;
    }
    const request = pending[kind] = {};
    report();
    try {
      const stream = await capture({ [kind]: constraints[kind] });
      if (pending[kind] !== request) return stream.getTracks().forEach(track => track.stop());
      const [track] = stream.getTracks();
      local[kind] = track;
      track.addEventListener('ended', () => {
        if (local[kind] !== track) return;
        void toggle(kind);
        error = kind === 'audio' ? '麦克风已断开' : '摄像头已断开';
        report();
      }, { once: true });
      publish(current, kind);
    } catch {
      if (pending[kind] !== request) return;
      error = kind === 'audio' ? '麦克风不可用，请检查权限' : '摄像头不可用，请检查权限';
    } finally {
      if (pending[kind] === request) { delete pending[kind]; report(); }
    }
  }

  function failed(session) {
    if (!session || session !== current) return;
    disconnect();
    status = '通话重连中';
    report();
  }
  async function join(session, grant) {
    const sdk = await load();
    if (session !== current) return;
    sdk.disableLogUpload();
    sdk.setLogLevel?.(4);
    session.sdk = sdk;
    const client = session.client = sdk.createClient({ mode: 'rtc', codec: 'h264' });
    const peer = grant.uid === 1 ? 2 : 1;
    const subscriptions = {};
    async function subscribe(user, kind) {
      if (session !== current || user.uid !== peer || !kinds.includes(kind) || subscriptions[kind]) return;
      const attempt = subscriptions[kind] = {};
      try {
        await client.subscribe(user, kind);
        if (session !== current || subscriptions[kind] !== attempt) return;
        remote[kind] = user[kind + 'Track'].getMediaStreamTrack();
        report();
      } catch {
        if (session !== current || subscriptions[kind] !== attempt) return;
        delete subscriptions[kind];
        setTimeout(() => {
          if (session === current && user[kind === 'video' ? 'hasVideo' : 'hasAudio']) void subscribe(user, kind);
        }, 1500);
      }
    }
    function remove(user, kind) {
      if (session !== current || user.uid !== peer) return;
      delete subscriptions[kind];
      delete remote[kind];
      report();
    }
    client.on('user-published', subscribe);
    client.on('user-unpublished', remove);
    client.on('user-left', user => kinds.forEach(k => remove(user, k)));
    client.on('network-quality', ({ uplinkNetworkQuality, downlinkNetworkQuality }) => {
      if (current !== session) return;
      const video = session.published.video?.sdk;
      if (!video || video === session.reduced || Math.max(uplinkNetworkQuality, downlinkNetworkQuality) < 4) return;
      session.reduced = video;
      void video.setEncoderConfiguration({ width: 160, height: 120, frameRate: 8, bitrateMax: 90 }).catch(() => {});
    });
    client.on('token-privilege-will-expire', () => { session.renew = true; });
    client.on('token-privilege-did-expire', () => failed(session));
    client.on('connection-state-change', state => {
      if (session !== current) return;
      if (state === 'DISCONNECTED') return failed(session);
      status = state === 'CONNECTED' ? '' : '连接中…';
      report();
    });
    await client.join(grant.app, grant.channel, grant.token, grant.uid);
    if (session !== current) return client.leave();
    session.joined = true;
    status = '';
    report();
    for (const user of client.remoteUsers) {
      if (user.hasAudio) void subscribe(user, 'audio');
      if (user.hasVideo) void subscribe(user, 'video');
    }
    for (const kind of kinds) publish(session, kind);
  }

  async function sync() {
    if (polling || closed) return;
    polling = true;
    const start = performance.now();
    try {
      const active = Boolean(local.audio || local.video);
      const result = await exchange({ active, retired, channel: current?.channel, renew: current?.renew });
      if (closed) return;
      const deadline = start + Math.min(3000, result.leaseMs ?? 3000);
      if (performance.now() >= deadline) {
        disconnect();
        status = '通话重连中';
        report();
        return;
      }
      retired = result.reset;
      alone = result.present === false;
      if (!result.channel) {
        const leaving = disconnect();
        report();
        if (result.reset) await leaving;
        if (closed) return;
        status = result.unavailable ? '通话服务暂不可用' : result.reset ? '切换中…' : '';
      } else {
        if (current?.channel !== result.channel) disconnect();
        if (!current && result.grant) {
          const session = current = { channel: result.channel, published: {}, work: Promise.resolve() };
          status = '连接中…';
          void join(session, result.grant).catch(() => failed(session));
        } else if (current?.renew && result.grant) {
          const session = current;
          session.renew = false;
          void session.client.renewToken(result.grant.token).catch(() => failed(session));
        }
        clearTimeout(watchdog);
        if (current) watchdog = setTimeout(failed, deadline - performance.now(), current);
      }
      report();
    } catch (e) {
      if (closed) return;
      if ([401, 403, 410].includes(e.status)) return close();
      disconnect();
      status = '通话重连中';
      report();
    } finally { polling = false; }
  }
  return { toggle, sync, close };
}
