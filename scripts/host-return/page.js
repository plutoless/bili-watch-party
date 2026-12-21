// Served only inside the launcher's two ephemeral browser contexts.
import { createRtcReceiver } from '/receiver.js';
import { hostPublisher } from './host.js';
import { loadSource } from './source.js';

const video = document.querySelector('video');
const audio = document.createElement('audio');
const lease = crypto.randomUUID();
const token = location.hash.slice(1);
const path = '/api' + location.pathname;
history.replaceState(null, '', location.pathname);
const status = window.trial = { stage: 'opening' };
let binding, attempt, revision, output, host, receiver, connection, proof, publication;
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
  if (ending || status.failure) return;
  status.failure = where;
  void host?.close().catch(() => {});
}
async function pump() {
  let reply;
  while (!ending && !status.failure) {
    const command = await poll({ reply });
    reply = undefined;
    if (command.kind === 'idle') continue;
    if (command.lease !== lease) throw Error('Wrong host');
    status.publisher = command.kind;
    try {
      reply = await host.handle(command);
    } catch (error) {
      status.reason = /^[A-Z_]{2,48}$/.test(error.code) ? error.code : error.name;
      fail(command.kind);
      await poll({ reply: { lease, seq: command.seq, publication: command.publication, kind: 'failed' } });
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
  const selected = view.playback.receiver;
  publication = view.playback.publication;
  status.stage = 'subscribing';
  connection = receiver.attach({
    binding: selected, scope: { roomId: view.id, attempt, epoch: revision, version: 0, generation: publication },
    video, opening: () => opening, onLoss: () => fail('receiver'),
    onInterruption: () => { status.interruptions = (status.interruptions ?? 0) + 1; },
  });
  await connection.tracksReady;
  status.stage = 'authorizing';
  proof = await connection.authorize({ gesture: false });
  window.backup = true;
  window.capStart(window.nativeSound, video);
  status.stage = 'ready';
}
window.releaseSeat = async () => {
  if (status.stage !== 'ready' || !connection.tracksPresent() || document.hidden) throw Error('Not ready');
  window.__sync.go = performance.now();
  window.__sync.origin = performance.timeOrigin;
  window.__sync.wall = Date.now();
  await post('playback', { action: 'ready', revision, proof, publication });
  status.stage = 'released';
};
window.cleanup = async () => {
  ending = true;
  clearInterval(timer);
  await connection?.detach();
  await host?.close();
};
window.inspectPlayback = () => ({
  ...status, position: output?.position, remoteAudio: !audio.muted && !audio.paused && !!audio.srcObject,
  remotePicture: !video.paused && video.videoWidth > 0 && !!video.srcObject,
  videoCount: document.querySelectorAll('video').length, frames: window.__sync.v.length,
  audioBlocks: window.__sync.a.length, routing: window.inspectSource(),
});
window.setup = async (bundle, digest) => {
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
      if (view.playback.phase === 'playing') { opening = false; status.stage = 'playing'; }
      else if (!opening || view.playback.error || view.playback.failure) fail('interruption');
    } catch { fail('presence'); }
  }, 1500);
  window.monitored = { video, audio };
  receiver = createRtcReceiver({ loadSdk: () => AgoraRTC, audio });
  if (room.role === 'host') {
    const file = document.querySelector('input').files[0];
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
    if (hash.join() !== digest) throw Error('Input mismatch');
    output = await loadSource(file, AgoraRTC, () => fail('source'));
    host = hostPublisher(output);
    if ((await poll({ register: true })).kind !== 'registered') throw Error('Host registration failed');
  }
  window.addEventListener('pagehide', () => void window.cleanup(), { once: true });
  document.querySelector('button').onclick = () => confirm().catch(() => fail(status.stage));
  status.stage = 'primed';
};
