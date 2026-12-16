import { fork } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openOpeningSource } from './opening-native.js';

const childFile = fileURLToPath(new URL('./rtc-profile-child.js', import.meta.url));
const closeMs = 750;

function groupGone(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  // Signal zero only observes the group. A recycled PGID is never targeted.
  try { process.kill(-pid, 0); } catch (error) { return error.code === 'ESRCH'; }
  return false;
}

export function startRtcProfile({ input, records, artifacts, profile, duration, audioDecoder, classifyOnly }) {
  const { signal, ...sourceInput } = input;
  signal.throwIfAborted();
  if (process.platform === 'win32') throw new Error('Profile custody requires POSIX process groups');
  const source = openOpeningSource(input.mediaPath, input.sourceIdentity);
  let child;
  try {
    child = fork(childFile, [], {
      detached: true, execArgv: [], serialization: 'advanced',
      env: { PATH: process.env.PATH },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc', source.fd],
    });
  } finally {
    source.close();
  }
  const pid = child.pid;
  let leaderExited = false, confirmed = false, stopped = false, id, error, checking;
  const leader = new Promise(resolve => {
    child.on('error', failure => { error = failure; });
    child.on('message', value => { id = value; });
    child.once('close', (_code, reason) => {
      leaderExited = true;
      abort[Symbol.dispose]();
      resolve(reason);
    });
  });
  function requestStop() {
    if (stopped || leaderExited) return;
    stopped = true;
    if (child.connected) {
      try {
        child.send(null, failure => { if (failure && child.connected) child.disconnect(); });
      } catch {
        if (child.connected) child.disconnect();
      }
    }
  }
  const abort = addAbortListener(signal, requestStop);
  function sendFailed(failure) {
    if (failure) { error = failure; requestStop(); }
  }
  if (signal.aborted) requestStop();
  else {
    try {
      child.send({ module: artifacts['profile.mjs'], input: sourceInput, records, artifacts, profile, duration, audioDecoder, classifyOnly }, sendFailed);
    } catch (failure) {
      sendFailed(failure);
    }
  }
  function confirmClosure() {
    if (confirmed) return Promise.resolve(true);
    return checking ??= (async () => {
      const ends = performance.now() + closeMs;
      let timer;
      try {
        await Promise.race([leader, new Promise(resolve => { timer = setTimeout(resolve, closeMs); })]);
      } finally {
        clearTimeout(timer);
      }
      if (!leaderExited) return false;
      if (pid === undefined) return confirmed = Boolean(error);
      for (;;) {
        if (groupGone(pid)) return confirmed = true;
        if (performance.now() >= ends) return false;
        await delay(10);
      }
    })().finally(() => { checking = undefined; });
  }
  const result = leader.then(async reason => {
    // The supervisor ends the group even after a successful profile. A result
    // cannot release source custody until the kernel reports the group absent.
    if (await confirmClosure() && !error && reason === 'SIGKILL' && id && !signal.aborted && !stopped) {
      if (id === 'unsupported-source' || id.code === 'unsupported-source') {
        throw Object.assign(new Error('Source is outside the approved RTC profile'), { code: 'unsupported-source', reason: id.reason, observed: id.observed });
      }
      return id;
    }
    throw new Error('Unsupported or stopped RTC source profile');
  });
  return {
    result,
    close() { requestStop(); return confirmClosure(); },
  };
}
