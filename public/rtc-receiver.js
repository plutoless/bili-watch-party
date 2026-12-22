// The Room retires an opening receiver at its shared cutoff.
const openingTimeoutMs = 10_000;
const recoveryTimeoutMs = 8_000;
const publicationFlags = { audio: 'hasAudio', video: 'hasVideo' };

// Attach only the two tracks of this room's publisher to the selected elements.
async function joinAudience({ sdk, binding, video, audio, mediaStream, signal, closed, lost, opening, onInterruption, renew, onRenewal }) {
  let client;
  try {
    signal.throwIfAborted();
    sdk.disableLogUpload();
    client = sdk.createClient({ mode: 'live', codec: 'h264' });
  } catch (error) {
    closed();
    throw error;
  }
  const tracks = new Map();
  const pending = new Set();
  const earlyPublications = new Map();
  const listeners = [];
  let selectionPublished = false;
  let closing, joining, reconnectTimer, joined = false, connected = false, qualified = false;

  function cease(reason) {
    if (closing) return;
    void close().catch(() => {});
    lost(reason);
  }

  function state(value, _previous, reason) {
    if (closing || signal.aborted) return;
    if (value === 'CONNECTED') {
      connected = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    } else if (opening() && (value === 'DISCONNECTED' ||
        value === 'RECONNECTING' && reason && reason !== 'NETWORK_ERROR')) {
      cease(reason === 'NETWORK_ERROR' ? 'rtc-connection-interrupted' :
        reason === 'TOKEN_EXPIRE' ? 'rtc-credentials-expired' : undefined);
    } else if (connected && value === 'RECONNECTING' && !reconnectTimer) {
      qualified = false;
      if (!opening()) reconnectTimer = setTimeout(cease, recoveryTimeoutMs);
      onInterruption?.('reconnecting');
    } else if (connected && value === 'DISCONNECTED') cease();
  }

  async function published(user, type) {
    if (closing || signal.aborted || user.uid !== binding.publisher || !Object.hasOwn(publicationFlags, type) ||
        tracks.has(type) || pending.has(type)) return;
    if (!joined) {
      // Agora may report existing publications before join has returned our exact UID.
      earlyPublications.set(type, user);
      return;
    }
    pending.add(type);
    try {
      await client.subscribe(user, type);
      if (closing) return;
      const track = user[type + 'Track'];
      const native = track.getMediaStreamTrack();
      if (native.readyState !== 'live') throw new Error('Selected track ended');
      const element = type === 'video' ? video : audio;
      const stream = mediaStream(native);
      // A running room can intentionally stop source frames on Pause or Seek
      // while leaving both tracks published. Use the SDK loss events there.
      const interrupted = () => { qualified = false; onInterruption?.(); };
      const muted = () => { if (opening() && native.muted) interrupted(); };
      // Browser policy can leave the element paused while both tracks are live.
      const paused = () => { if (qualified && opening() && element.paused) interrupted(); };
      tracks.set(type, { track, native, element, stream, muted, paused });
      native.addEventListener('ended', cease, { once: true });
      native.addEventListener('mute', muted);
      element.addEventListener?.('pause', paused);
      element.srcObject = stream;
    } catch (error) {
      cease(error);
    } finally {
      pending.delete(type);
    }
  }

  const selectedLost = user => { if (user.uid === binding.publisher) cease(); };
  let renewal, retryTimer;
  function renewAccess() {
    if (closing || signal.aborted || renewal) return;
    clearTimeout(retryTimer);
    renewal = Promise.resolve().then(renew).then(token => {
      if (!closing && !signal.aborted) return client.renewToken(token);
    }).then(() => {
      if (!closing && !signal.aborted) onRenewal?.(true);
    }).catch(() => {
      if (closing || signal.aborted) return;
      onRenewal?.(false);
      retryTimer = setTimeout(renewAccess, 3000);
    }).finally(() => { renewal = undefined; });
  }
  const events = {
    'user-published': published,
    'user-unpublished': selectedLost,
    'user-left': selectedLost,
    'connection-state-change': state,
    'token-privilege-will-expire': renewAccess,
    'token-privilege-did-expire': () => cease('rtc-credentials-expired'),
  };
  const abort = () => { void close().catch(() => {}); };

  function close() {
    closing ??= Promise.resolve().then(async () => {
      clearTimeout(retryTimer);
      clearTimeout(reconnectTimer);
      signal.removeEventListener('abort', abort);
      if (selectionPublished) {
        try { sdk.onClient(client, false); } catch { /* Provider feedback never owns Leave. */ }
      }
      try {
        for (const [name, callback] of listeners) client.off(name, callback);
        for (const { track, native, element, stream, muted, paused } of tracks.values()) {
          native.removeEventListener('ended', cease);
          native.removeEventListener('mute', muted);
          element.removeEventListener?.('pause', paused);
          if (element.srcObject === stream) {
            element.pause();
            element.srcObject = null;
          }
          track.stop();
        }
      } finally {
        await joining?.catch(() => {});
        await client.leave();
        closed();
      }
    });
    return closing;
  }

  function reconcile() {
    if (closing || signal.aborted || client.connectionState !== 'CONNECTED' ||
        tracks.size + pending.size >= 2) return;
    const user = client.remoteUsers?.find(remote => remote.uid === binding.publisher);
    for (const [type, flag] of Object.entries(publicationFlags)) {
      if (tracks.has(type) || pending.has(type)) continue;
      const visible = user?.[flag] === true;
      if (visible) void published(user, type);
    }
  }

  function live() {
    if (!connected || closing || client.connectionState !== 'CONNECTED' || tracks.size !== 2) return false;
    const selected = [...tracks.values()].every(({ native, element, stream }) =>
      native.readyState === 'live' && element.srcObject === stream);
    if (!selected) cease();
    return selected && (!opening() || [...tracks.values()].every(({ native }) => !native.muted));
  }

  try {
    signal.throwIfAborted();
    signal.addEventListener('abort', abort, { once: true });
    for (const entry of Object.entries(events)) {
      client.on(...entry);
      listeners.push(entry);
    }
    if (sdk.onClient) {
      selectionPublished = true;
      sdk.onClient(client, true);
    }
    signal.throwIfAborted();
    await client.setClientRole('audience', { level: 1 });
    signal.throwIfAborted();
    joining = Promise.resolve(client.join(binding.app, binding.channel, binding.token, binding.uid));
    if (await joining !== binding.uid || closing) throw new Error('Wrong audience join');
    connected = true;
    joined = true;
    for (const [type, user] of earlyPublications) {
      if (user[publicationFlags[type]] !== false) void published(user, type);
    }
    earlyPublications.clear();
    return {
      live, reconcile, close, renewAccess,
      qualify() { return qualified = live(); },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export function createRtcReceiver({
  loadSdk = () => globalThis.AgoraRTC, mediaStream = track => new MediaStream([track]),
  audio = document.createElement('audio'),
} = {}) {
  let owned;
  // Reserve room for one current SDK client beside an old client awaiting Leave.
  // Never release a slot on an unconfirmed Leave.
  const outstanding = new Set();
  const canAttach = () => !owned && outstanding.size < 2;
  const frameCount = video => {
    const quality = video.getVideoPlaybackQuality?.();
    return quality && quality.totalVideoFrames - quality.droppedVideoFrames;
  };
  const delay = () => new Promise(resolve => setTimeout(resolve, 20));
  return {
    canAttach,
    setVolume(value) { audio.volume = value; },
    prime(video) {
      return Promise.all([video.play(), audio.play()]);
    },
    attach({ binding, scope, video, onLoss, onInterruption, renew, onRenewal, opening = () => true, loadSdk: loadSelectedSdk = loadSdk }) {
      if (!canAttach() || !['roomId', 'attempt', 'epoch', 'version', 'generation'].every(
        key => scope[key] === binding.scope?.[key])) throw new Error('Invalid selected audience');
      const controller = owned = new AbortController();
      outstanding.add(controller);
      const closed = () => outstanding.delete(controller);
      const same = () => owned === controller && !controller.signal.aborted;
      const lost = reason => {
        if (same()) onLoss(reason?.code === 'NETWORK_ERROR' ? 'rtc-connection-interrupted' : reason);
      };

      video.muted = true;
      let remote;
      const joined = Promise.resolve().then(() => loadSelectedSdk()).then(sdk =>
        joinAudience({ sdk, binding: binding.rtc, video, audio, mediaStream, signal: controller.signal, closed, lost, opening, onInterruption, renew, onRenewal }), error => {
        closed();
        throw error;
      });
      const tracks = joined.then(async selection => {
        const until = performance.now() + (opening() ? openingTimeoutMs : recoveryTimeoutMs);
        while (same() && !selection.live() && performance.now() < until) {
          selection.reconcile();
          await delay();
        }
        if (!same() || !selection.live()) throw new Error('No current selected tracks');
        remote = selection;
      });
      void tracks.catch(lost);

      async function authorize(current) {
        if (!current() || (opening() && globalThis.document?.hidden)) throw new Error('Opening interrupted');
        if (!same() || !remote.live()) throw new Error('Selected tracks no longer available');
        const before = opening() ? frameCount(video) : undefined;
        audio.muted = false;
        await Promise.all([video.play(), audio.play()]);
        controller.signal.throwIfAborted();
        if (!opening()) {
          if (!remote.qualify()) throw new Error('Selected tracks no longer available');
          return;
        }
        const until = performance.now() + openingTimeoutMs;
        while (same() && current() && performance.now() < until) {
          // Selected local neutral frame activity is readiness only. It has no source PTS.
          if (!document.hidden && !video.paused && !audio.paused && video.readyState >= 2 &&
              Number.isFinite(before) && frameCount(video) > before && remote.qualify()) return binding.proof;
          await delay();
        }
        throw new Error('No fresh selected video frame activity');
      }

      return {
        tracksReady: tracks,
        retryRenewal() { if (same()) remote?.renewAccess(); },
        tracksPresent: () => same() && remote?.live() === true,
        setOpeningHidden(hidden) { if (same() && hidden) audio.muted = true; },
        authorize({ gesture, current = () => true }) {
          // A retry calls both native play methods within the actual user action.
          return gesture && remote ? authorize(current) : tracks.then(() => authorize(current));
        },
        detach() {
          if (!same()) return;
          owned = undefined;
          controller.abort();
          video.pause();
          video.srcObject = null;
          audio.pause();
          audio.srcObject = null;
          void joined.then(selection => selection.close()).catch(() => {});
        },
      };
    },
  };
}
