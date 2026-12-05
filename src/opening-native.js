import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, constants, fstatSync, lstatSync, openSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { withoutAgoraCredentials } from './agora-rtc.js';
import { createDetachedOpeningOwner } from './detached-opening-owner.js';
import { defaultOpeningRecords, openingTarget, readOpeningRecord, readTargetOpening, requireOpeningReaderEnd, validOpeningRecordCount } from './opening-reader-frame.js';

const nativeDirectory = '/usr/local/lib/bili-opening';
const require = createRequire(import.meta.url);
const identityFields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];

export function createPackagedOpeningOwner({ spawnPublisher, sourceGuard, controlReplyFd, nativeStartup, preReadyNeutral } = {}) {
  if (typeof spawnPublisher !== 'function') throw new TypeError('An opening publisher launcher is required');
  if (process.platform !== 'linux') throw new Error('Packaged opening requires a Linux shared clock');
  const { sample } = require(nativeDirectory + '/clock-binding.node');
  return createDetachedOpeningOwner({ sample, spawnChild: spawnPublisher, sourceGuard, controlReplyFd, nativeStartup, preReadyNeutral });
}

function regularFileIdentity(stat) {
  return stat.isFile() ? identityFields.map(key => stat[key]).join(':') : undefined;
}

export function openingDescriptorIdentity(fd) {
  return regularFileIdentity(fstatSync(fd, { bigint: true }));
}

export function openingSourceIdentity(path) {
  try { return regularFileIdentity(lstatSync(path, { bigint: true })); }
  catch { return undefined; }
}

export function openOpeningSource(path, expected) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const identity = openingDescriptorIdentity(fd);
    if (!identity || identity !== expected || openingSourceIdentity(path) !== expected) {
      throw new Error('The admitted opening source has changed');
    }
    return { fd, close: () => closeSync(fd) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function launchOpeningReader({ mediaPath, ownCursor, signal, sourceIdentity, sourceFd },
  binary = nativeDirectory + '/reader', libraryDirectory) {
  let child;
  let closed = false;
  let stopping;
  async function waitForClose(ms) {
    if (closed) return true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms).unref();
    try {
      await once(child, 'close', { signal: controller.signal });
      return true;
    } catch {
      return closed;
    } finally {
      clearTimeout(timer);
    }
  }
  async function stopChild() {
    if (!child || closed) return true;
    try { child.stdin.end(); } catch { /* EOF is best effort. */ }
    if (await waitForClose(250)) return true;
    try { child.kill('SIGKILL'); } catch { /* Exact close is the confirmation. */ }
    return waitForClose(750);
  }

  signal.throwIfAborted();
  const expected = sourceIdentity ?? openingSourceIdentity(mediaPath);
  const source = sourceFd === undefined ? openOpeningSource(mediaPath, expected) : null;
  try {
    const fd = source?.fd ?? sourceFd;
    if (regularFileIdentity(fstatSync(fd, { bigint: true })) !== expected || openingSourceIdentity(mediaPath) !== expected) {
      throw new Error('Opening source changed before the reader opened it');
    }
    ownCursor(() => stopping ??= stopChild().then(exited => {
      if (!exited) stopping = undefined;
      return exited;
    }));
    signal.throwIfAborted();
    // Registration can call the reaper synchronously, before a child exists.
    if (stopping) throw new DOMException('Opening reader stopped before launch', 'AbortError');
    const env = libraryDirectory === undefined ? withoutAgoraCredentials() :
      { PATH: process.env.PATH, LD_LIBRARY_PATH: libraryDirectory };
    child = spawn(binary, [], { env, stdio: ['pipe', 'pipe', 'inherit', fd] });
    child.once('close', () => { closed = true; });
    child.on('error', () => {});
    child.stdin.on('error', () => {});
    return child;
  } finally {
    source?.close();
  }
}

// Reader exit and its final stdout frame can be observed in either order.
function ownReaderStream(reader, lifetime) {
  let exited = false;
  let cleanClose;
  let pulling = false;
  let ended = false;
  let failed = false;
  let stopOnLoss;
  let terminal;
  function lose() {
    if (failed) return;
    failed = true;
    terminal?.resolve(false);
    stopOnLoss?.();
  }
  function finished(code, signal) {
    exited = true;
    if (code !== 0 || signal !== null || (!pulling && !ended)) lose();
  }
  reader.once('exit', finished);
  reader.once('close', (code, signal) => {
    cleanClose = code === 0 && signal === null;
    finished(code, signal);
  });
  reader.once('error', lose);

  const live = () => !failed && !exited && reader.exitCode == null && reader.signalCode == null;
  // Only settlement of an already-entered Release can await this pull.
  live.settlement = () => {
    if (failed || lifetime.aborted) return false;
    if (ended || live()) return true;
    if (!exited || !pulling) return false;
    terminal ??= Promise.withResolvers();
    return terminal.promise;
  };
  lifetime.addEventListener('abort', () => terminal?.resolve(false), { once: true });
  live.onLoss = stop => {
    stopOnLoss = stop;
    if (!live()) stop();
    return () => { stopOnLoss = undefined; };
  };
  return {
    live,
    async pull(transportSignal) {
      const signal = AbortSignal.any([lifetime, transportSignal]);
      signal.throwIfAborted();
      if (pulling || !live()) throw new Error('Opening reader unavailable for credit');
      pulling = true;
      try {
        await new Promise((resolve, reject) => {
          reader.stdin.write('N', error => error ? reject(error) : resolve());
        });
        const record = await readOpeningRecord(reader.stdout, signal);
        if (record) {
          if (!live()) throw new Error('Opening reader closed without framed EOF');
          return record;
        }
        await requireOpeningReaderEnd(reader.stdout, signal);
        if (cleanClose === undefined) await once(reader, 'close', { signal });
        signal.throwIfAborted();
        if (failed || !cleanClose) throw new Error('Opening reader EOF without clean close');
        ended = true;
        terminal?.resolve(true);
        return null;
      } catch (error) {
        lose();
        throw error;
      } finally {
        pulling = false;
      }
    },
  };
}

// Explicit startServer opt-in. The trusted publisher must enforce the existing
// Release protocol before emitting any of the prepared records.
export function createNativeOpening({ spawnPublisher, sample, controlReplyFd, launchReader = launchOpeningReader,
  publishOpening = grant => grant.dispatchOwner(), inspectPrepared, nativeStartup, preReadyNeutral,
  initialRecordCount = defaultOpeningRecords, requireCleanSpentExit = false, playbackReceipts = false } = {}) {
  if (!validOpeningRecordCount(initialRecordCount)) throw new Error('Invalid initial RTC record count');
  if (typeof spawnPublisher !== 'function') throw new TypeError('An opening publisher launcher is required');
  if (playbackReceipts && typeof sample !== 'function') throw new TypeError('Playback receipts require a verified clock');
  const staged = new Map();
  const findPrepared = scope => {
    const input = staged.get(scope.inputDir);
    if (input && !input.claimed && input.roomId === scope.roomId &&
        input.attempt === scope.attempt && input.mediaPath === scope.mediaPath) return input;
  };
  const sourceGuard = scope => findPrepared(scope)?.readerStream.live;
  const spawnPrepared = (scope, ownSource) => {
    const input = findPrepared(scope);
    if (!input) throw new Error('No matching prepared opening reader');
    input.claimed = true;
    ownSource(input.stop);
    return spawnPublisher(scope, { reader: input.reader, records: input.records, pull: input.readerStream.pull });
  };
  const openingOwner = sample
    ? createDetachedOpeningOwner({ sample, spawnChild: spawnPrepared, sourceGuard, controlReplyFd, nativeStartup, preReadyNeutral,
      requireCleanSpentExit, playbackReceipts })
    : createPackagedOpeningOwner({ spawnPublisher: spawnPrepared, sourceGuard, controlReplyFd, nativeStartup, preReadyNeutral });
  return {
    openingOwner,
    publishOpening,
    openingPreparation: {
      async prepare(input) {
        const { inputDir, mediaPath, roomId, attempt, signal } = input;
        if (input.target && initialRecordCount !== defaultOpeningRecords) {
          throw new Error('Extended RTC opening profile cannot prepare Recovery');
        }
        let stop;
        const reader = launchReader({
          ...input,
          ownCursor(reap) {
            let stopping;
            stop = () => stopping ??= Promise.resolve().then(reap).then(closed => closed === true, () => false)
              .then(closed => {
                if (closed) staged.delete(inputDir);
                else stopping = undefined;
                return closed;
              });
            input.ownCursor(stop);
          },
        });
        if (!stop) throw new Error('Opening reader did not register its reaper');
        const readerStream = ownReaderStream(reader, signal);
        if (input.onReaderClose) reader.once('close', input.onReaderClose);
        let records = [], origin;
        if (input.target) ({ records, origin } = await readTargetOpening(reader, signal, openingTarget(input.target)));
        for (let i = records.length; i < initialRecordCount; i++) {
          signal.throwIfAborted();
          reader.stdin.write('N');
          const record = await readOpeningRecord(reader.stdout, signal);
          if (!record) throw new Error('Opening reader ended during priming');
          records.push(record);
        }
        if (!records.find(record => record.kind === 'V')?.key || !records.some(record => record.kind === 'A')) {
          throw new Error('Opening reader needs a key frame and audio before handoff');
        }
        if (initialRecordCount !== defaultOpeningRecords &&
            records.filter(record => record.kind === 'A').reduce((bytes, record) => bytes + record.payload.length, 0) < 960) {
          throw new Error('Opening reader needs a full PCM block before handoff');
        }
        if (inspectPrepared) {
          await inspectPrepared(input, records);
          signal.throwIfAborted();
        }
        await writeFile(join(inputDir, 'opening.json'), JSON.stringify({ roomId, attempt, pid: reader.pid }), {
          flag: 'wx', signal,
        });
        signal.throwIfAborted();
        staged.set(inputDir, { roomId, attempt, mediaPath, reader, records: Object.freeze(records), stop, readerStream });
        return origin;
      },
    },
  };
}
