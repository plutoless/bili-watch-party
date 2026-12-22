// Served only inside the launcher's two ephemeral browser contexts.
import { createRtcReceiver } from '/receiver.js';
import { hostPublisher } from './host.js';
import { sendControl } from './control.js';
import { watchSeat } from './seat.js';
import { bufferStatus } from './position.js';
import { loadSource } from './source.js';

const video = document.querySelector('video');
const audio = document.createElement('audio');
const lease = crypto.randomUUID();
const token = location.hash.slice(1);
const path = '/api' + location.pathname;
history.replaceState(null, '', location.pathname);
const status = window.trial = { stage: 'opening' };
let binding, attempt, revision, output, host, receiver, seat, lastCommand;
const events = window.__sync.controls = [];
function mark(event, position = output?.position, target) {
  const entry = { event, at: performance.now(), wall: Date.now(), position };
  if (event === 'seek-received' || event === 'play-received') {
    entry.target = event === 'seek-received' ? target : position;
    entry.buffered = output.buffered;
    entry.bufferStatus = bufferStatus(entry.buffered, entry.target);
  }
  events.push(entry);
}
let selectedPublication;
let opening = true, ending = false, timer;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function post(action, fields) {
  const res = await fetch(path + '/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ binding, ...fields }), signal: AbortSignal.timeout(4500),
  });
  if (!res.ok) throw Error('Room rejected request');
  return res.json();
}
const poll = fields => post('playback', { action: 'trial-poll', attempt, lease, ...fields });
function fail(where) {
  if (ending || status.publisherLost) return;
  status.failure = where;
  status.publisherLost = true;
  void seat?.detach();
  if (host && lastCommand) {
    const { seq, publication } = lastCommand;
    void poll({ reply: { kind: 'lost', lease, seq, publication } }).catch(() => {});
  }
  void host?.close().catch(() => {});
}
async function pump() {
  let reply;
  while (!ending && !status.publisherLost) {
    const command = await poll({ reply });
    reply = undefined;
    if (command.kind === 'idle') continue;
    if (command.lease !== lease) throw Error('Wrong host');
    lastCommand = command;
    try {
      mark(command.kind + '-received', output.position, command.target);
      reply = await host.handle(command);
      status.publisher = command.kind;
      mark(command.kind + '-applied');
    } catch (error) {
      status.reason = /^[A-Z_]{2,48}$/.test(error.code) ? error.code : error.name;
      fail(command.kind);
      return;
    }
  }
}
async function confirm() {
  receiver.prime(video).catch(() => {});
  if (host) {
    await output.prime();
    void pump().catch(() => fail('poll'));
  }
  status.stage = 'confirming';
  let view = await post('playback', { action: 'confirm', revision });
  while (!view.playback.receiver) {
    if (ending || status.failure || view.playback.failure || view.playback.error) throw Error('Preparation failed');
    status.stage = view.playback.phase;
    await delay(45);
    view = await post('presence', {});
  }
  status.stage = 'subscribing';
  seat = watchSeat({ receiver, video, post, opening: () => opening, interrupted: reason => {
    status.failure = reason;
    void seat.detach();
  } });
  document.addEventListener('visibilitychange', () => { if (document.hidden) void seat.hidden(); });
  selectedPublication = view.playback.publication;
  await seat.connect(view);
  window.backup = true;
  window.capStart(window.nativeSound, video);
  status.stage = 'ready';
}
window.releaseSeat = async () => {
  if (status.stage !== 'ready' || document.hidden) throw Error('Not ready');
  window.__sync.go = performance.now();
  window.__sync.origin = performance.timeOrigin;
  window.__sync.wall = Date.now();
  await seat.ready();
  status.stage = 'released';
};
window.cleanup = async () => {
  ending = true;
  clearInterval(timer);
  await seat?.detach();
  await host?.close();
};
window.inspectPlayback = () => ({
  ...status, position: output?.position, observationEnded: output?.observationEnded, remoteAudio: !audio.muted && !audio.paused && !!audio.srcObject,
  remotePicture: !video.paused && video.videoWidth > 0 && !!video.srcObject,
  videoCount: document.querySelectorAll('video').length, frames: window.__sync.v.length,
  audioBlocks: window.__sync.a.length, routing: window.inspectSource(),
});
window.setup = async (bundle, digest, controls) => {
  const { AgoraRTC } = await import(bundle);
  AgoraRTC.disableLogUpload();
  AgoraRTC.setLogLevel(4);
  const room = await post('open', { tabId: crypto.randomUUID(), pageId: crypto.randomUUID(), generation: 1 });
  binding = room.binding;
  attempt = room.attempt;
  revision = room.playback.revision;
  timer = setInterval(async () => {
    try {
      const view = await post('presence', {});
      if (['playing', 'paused'].includes(view.playback.phase)) {
        opening = false;
        status.stage = view.playback.phase;
        if (view.playback.control?.failure) fail('control receipt');
      }
      else if (!opening || view.playback.error || view.playback.failure) fail('interruption');
    } catch { fail('presence'); }
  }, 1500);
  window.monitored = { video, audio };
  receiver = createRtcReceiver({ loadSdk: () => AgoraRTC, audio });
  if (room.role === 'host') {
    const registration = await poll({ register: true });
    if (registration.kind !== 'registered') throw Error('Host registration failed');
    let input = registration.sourceUrl;
    if (digest) {
      input = document.querySelector('input').files[0];
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await input.arrayBuffer()));
      if (hash.join() !== digest) throw Error('Input mismatch');
    } else if (!input) throw Error('Missing remote source');
    output = await loadSource(input, AgoraRTC, () => fail('source'),
      controls ? position => mark('source-ended', position) : undefined);
    host = hostPublisher(output);
  }
  if (controls) {
    const action = room.role === 'guest' ? 'pause' : 'play';
    const button = document.createElement('button');
    button.id = action;
    button.textContent = action;
    button.onclick = async () => {
      button.disabled = true;
      mark(action + '-click');
      try {
        await sendControl(post, selectedPublication, action);
        mark(action + '-accepted');
      } catch { fail('control'); }
    };
    document.body.prepend(button);
  }
  window.addEventListener('pagehide', () => void window.cleanup(), { once: true });
  document.querySelector('#watch').onclick = () => confirm().catch(() => fail(status.stage));
  status.stage = 'primed';
};
