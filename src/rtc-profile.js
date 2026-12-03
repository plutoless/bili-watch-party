import { fork } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { fileURLToPath } from 'node:url';
import { openOpeningSource } from './opening-native.js';

const childFile = fileURLToPath(new URL('./rtc-profile-child.js', import.meta.url));

export function startRtcProfile({ input, records, artifacts, profile, duration }) {
  const { signal, ...sourceInput } = input;
  signal.throwIfAborted();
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
  let closed = false, id, error;
  const result = new Promise((resolve, reject) => {
    child.on('error', failure => { error = failure; });
    child.on('message', value => { id = value; });
    child.once('close', (code, reason) => {
      closed = true;
      abort[Symbol.dispose]();
      if (!error && code === 0 && reason === null && id && !signal.aborted) resolve(id);
      else reject(new Error('Unsupported or stopped RTC source profile'));
    });
  });
  function terminate() {
    if (closed || !child.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Exact close still decides custody. */ }
  }
  const abort = addAbortListener(signal, terminate);
  function sendFailed(failure) {
    if (failure) { error = failure; terminate(); }
  }
  try {
    child.send({ module: artifacts['profile.mjs'], input: sourceInput, records, artifacts, profile, duration }, sendFailed);
  } catch (failure) {
    sendFailed(failure);
  }
  return {
    result,
    async close() {
      terminate();
      let timer;
      try {
        return await Promise.race([result.then(() => true, () => closed),
          new Promise(resolve => { timer = setTimeout(() => resolve(false), 750); })]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
