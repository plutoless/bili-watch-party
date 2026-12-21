(() => {
  let rec,
    canvas,
    g,
    clips = [],
    aud = [],
    details = {},
    capturing = false;
  const now = () => performance.now();
  window.capSound = (a, context) => {
    if (capturing && window.backup) {
      const copy = new Float32Array(a);
      if (!aud.length) details.soundStart = [now(), context.currentTime, copy.length, context.sampleRate];
      aud.push(copy);
      details.soundEnd = [now(), context.currentTime];
    }
  };
  window.capPicture = (el, m) => {
    if (!capturing) return;
    g.drawImage(el, 0, 0, canvas.width, canvas.height);
  };
  window.capStart = (audio, el) => {
    canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    g = canvas.getContext('2d', { alpha: false });
    g.fillStyle = '#000';
    g.fillRect(0, 0, 1280, 720);
    const mix = new MediaStream([canvas.captureStream(60).getVideoTracks()[0], audio]);
    window.capStream = mix;
    rec = new MediaRecorder(mix, {
      mimeType: 'video/mp4',
      videoBitsPerSecond: 2200000,
      audioBitsPerSecond: 128000,
    });
    rec.ondataavailable = (e) => {
      if (e.data.size) clips.push(e.data);
    };
    rec.onerror = (e) => (details.error = e.error?.name || 'recorder');
    rec.onstop = () => {
      details.stopped = now();
    };
    rec.start(1500);
    details.start = now();
    capturing = true;
    return [rec.state, rec.mimeType, audio.readyState, el.videoWidth, el.videoHeight];
  };

  async function send(name, b) {
    const size = 1024 * 1024;
    for (let i = 0; i < b.size; i += size) {
      const r = await fetch('/record/' + name, {
        method: 'POST',
        body: new Uint8Array(await b.slice(i, i + size).arrayBuffer()),
      });
      if (!r.ok) throw Error('transfer failed');
    }
  }
  window.capStop = async () => {
    if (!rec) return;
    capturing = false;
    details.stop = now();
    if (rec.state !== 'inactive') rec.stop();
    for (let i = 0; i < 80 && !details.stopped; i++) await new Promise((r) => setTimeout(r, 50));
    await send('capture.mp4', new Blob(clips));
    if (window.backup) {
      await send('pcm.f32', new Blob(aud));
    }
    await send('details.json', new Blob([JSON.stringify({ ...details, go: window.__sync?.go })]));
    return [clips.length, details.error, details.stop - details.start, aud.length];
  };
})();

(() => {
  const out = (window.__sync = { v: [], a: [], stats: [], outboundVideo: [], ev: [], errs: [] }),
    now = () => Math.round(performance.now()),
    pcs = [];
  out.columns = {
    v: 'callbackMs expectedDisplayMs mediaSeconds luma8x5 presentedFrames rtpTimestamp captureMs receiveMs',
    a: 'callbackMs contextMs playbackMs energyTenthsDb differenceTenthsDb',
    stats: 'timeMs videoSeconds audioSeconds contextState inbound audioPaused videoPaused muted width height',
    outboundVideo: 'timeMs width height framesEncoded bytesSent qualityLimitationReason statsTimestampMs',
    inbound:
      'kind bytesReceived jitterBufferDelaySeconds emittedCount framesDecoded framesDropped totalAudioEnergy packetsLost estimatedPlayoutTimestampMs jitterSeconds concealedSamples totalSamplesReceived packetsReceived insertedSamplesForDeceleration removedSamplesForAcceleration jitterBufferTargetDelaySeconds lastPacketReceivedTimestampMs silentConcealedSamples',
  };
  const ev = (name, ...v) => out.ev.push([now(), name, ...v]);
  const orig = window.RTCPeerConnection;
  window.RTCPeerConnection = new Proxy(orig, {
    construct(t, a) {
      const pc = new t(...a);
      pcs.push(pc);
      return pc;
    },
  });
  let ctx, src, proc, vol, vid, au;
  document.addEventListener(
    'click',
    () => {
      try {
        ctx ??= new AudioContext({ sampleRate: 48000 });
        ctx.resume().then(() => ev('context', ctx.state, ctx.sampleRate, ctx.baseLatency, ctx.outputLatency));
      } catch (e) {
        ev('err', e.name);
      }
    },
    true,
  );
  const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
  Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
    ...desc,
    set(stream) {
      desc.set.call(this, stream);
      if (!stream || (this !== window.monitored?.video && this !== window.monitored?.audio)) return;
      const el = this,
        kind = this.tagName;
      ev(kind, 'set');
      for (const name of ['playing', 'pause', 'waiting', 'stalled', 'canplay', 'loadeddata'])
        el.addEventListener(name, () => ev(kind, name, el.currentTime));
      if (kind === 'VIDEO') sampleVideo(el, stream);
      if (kind === 'AUDIO') sampleAudio(el, stream);
    },
  });
  function sampleVideo(el, stream) {
    vid = el;
    const c = document.createElement('canvas');
    c.width = 8;
    c.height = 5;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingQuality = 'high';
    function frame(t, m) {
      try {
        window.capPicture(el, m);
        g.drawImage(el, 0, 0, 8, 5);
        const data = g.getImageData(0, 0, 8, 5).data;
        const l = [];
        for (let i = 0; i < data.length; i += 4)
          l.push(Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]));
        out.v.push([
          now(),
          Math.round(m.expectedDisplayTime),
          m.mediaTime,
          l,
          m.presentedFrames,
          m.rtpTimestamp,
          m.captureTime,
          m.receiveTime,
        ]);
      } catch (e) {
        if (out.errs.length < 4) out.errs.push(e.name);
      }
      if (el.srcObject === stream) el.requestVideoFrameCallback(frame);
    }
    el.requestVideoFrameCallback(frame);
  }
  function sampleAudio(el, stream) {
    const sourceTrack = stream.getAudioTracks()[0];
    if (au === el && window.nativeSound === sourceTrack && proc) return;
    if (proc) {
      proc.onaudioprocess = null;
      proc.disconnect();
      src.disconnect();
      vol.disconnect();
    }
    au = el;
    window.nativeSound = sourceTrack;
    try {
      ctx ??= new AudioContext({ sampleRate: 48000 });
      ctx.resume();
      src = ctx.createMediaStreamSource(stream);
      proc = ctx.createScriptProcessor(512, 1, 1);
      vol = ctx.createGain();
      vol.gain.value = 0;
      let last = 0;
      proc.onaudioprocess = (e) => {
        const buf = e.inputBuffer.getChannelData(0);
        let amp = 0,
          diff = 0;
        window.capSound(buf, ctx);
        for (const b of buf) {
          amp += b * b;
          diff += (b - last) ** 2;
          last = b;
        }
        out.a.push([
          now(),
          Math.round(ctx.currentTime * 1000),
          Math.round(e.playbackTime * 1000),
          Math.round(100 * Math.log10(amp / buf.length + 1e-10)),
          Math.round(100 * Math.log10(diff / buf.length + 1e-10)),
        ]);
      };
      src.connect(proc);
      proc.connect(vol);
      vol.connect(ctx.destination);
      window.__refs = [ctx, src, proc, vol];
    } catch (e) {
      ev('aerr', e.name);
    }
  }
  setInterval(async () => {
    const rows = [];
    for (const pc of pcs)
      try {
        if (pc.connectionState === 'closed') continue;
        const stats = await pc.getStats();
        stats.forEach((s) => {
          if (s.type === 'outbound-rtp' && (s.kind || s.mediaType) === 'video') {
            out.outboundVideo.push([
              now(), s.frameWidth, s.frameHeight, s.framesEncoded, s.bytesSent, s.qualityLimitationReason, s.timestamp,
            ]);
          }
          if (s.type === 'inbound-rtp')
            rows.push([
              s.kind || s.mediaType,
              s.bytesReceived,
              s.jitterBufferDelay,
              s.jitterBufferEmittedCount,
              s.framesDecoded,
              s.framesDropped,
              s.totalAudioEnergy,
              s.packetsLost,
              s.estimatedPlayoutTimestamp,
              s.jitter,
              s.concealedSamples,
              s.totalSamplesReceived,
              s.packetsReceived,
              s.insertedSamplesForDeceleration,
              s.removedSamplesForAcceleration,
              s.jitterBufferTargetDelay,
              s.lastPacketReceivedTimestamp,
              s.silentConcealedSamples,
            ]);
        });
      } catch {}
    if (!au && !vid) return;
    out.stats.push([
      now(),
      vid?.currentTime,
      au?.currentTime,
      ctx?.state,
      rows,
      au?.paused,
      vid?.paused,
      au?.muted,
      vid?.videoWidth,
      vid?.videoHeight,
    ]);
  }, 100);
})();

// A receiver recording cannot reveal a second local soundtrack. Inspect source routing separately.
(() => {
  const edges = new Map();
  let player;
  const original = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (to, ...args) {
    if (this instanceof MediaElementAudioSourceNode && /^(blob:|https:)/.test(this.mediaElement.src)) player = this;
    if (!edges.has(this)) edges.set(this, new Set());
    edges.get(this).add(to);
    return original.call(this, to, ...args);
  };
  window.inspectSource = () => {
    if (!player) return null;
    const reachable = new Set([player]);
    for (const node of reachable) for (const child of edges.get(node) ?? []) reachable.add(child);
    return {
      visible: player.mediaElement.isConnected,
      speaker: reachable.has(player.context.destination),
      stream: [...reachable].some((node) => node instanceof MediaStreamAudioDestinationNode),
    };
  };
})();
