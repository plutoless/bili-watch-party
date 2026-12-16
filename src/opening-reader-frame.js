import { once } from 'node:events';

// At most six records are held for opening. The native relay checks the same
// per-track limits before allocating from its wire header.
export const maxOpeningVideoBytes = 2 * 1024 * 1024;
export const legacyOpeningVideoBytes = 128 * 1024;
export const maxOpeningAudioBytes = 128 * 1024;
export const openingPayloadLimit = kind => kind === 'V' ? maxOpeningVideoBytes : maxOpeningAudioBytes;
export const defaultOpeningRecords = 4;
export const extendedOpeningRecords = 6;
export const validOpeningRecordCount = count => count === defaultOpeningRecords || count === extendedOpeningRecords;

async function readExact(stream, size, signal, allowEnd = false) {
  const output = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    signal.throwIfAborted();
    const count = Math.min(size - offset, stream.readableLength);
    if (count === 0) {
      if (stream.readableEnded && allowEnd && offset === 0) return null;
      if (stream.readableEnded || stream.destroyed) throw new Error('Reader exited without a complete record');
      const waiting = new AbortController();
      const options = { signal: AbortSignal.any([signal, waiting.signal]) };
      try {
        await Promise.race(['readable', 'end', 'close'].map(event => once(stream, event, options)));
      } finally {
        waiting.abort();
      }
      continue;
    }
    const bytes = stream.read(count);
    bytes.copy(output, offset);
    offset += count;
  }
  return output;
}

export async function readOpeningRecord(stream, signal) {
  const header = await readExact(stream, 24, signal);
  const kind = String.fromCharCode(header[0]);
  const size = header.readUInt32LE(4);
  if (kind === 'E' && header.subarray(1).every(byte => byte === 0)) return null;
  if (!['V', 'A'].includes(kind) || size === 0 || size > openingPayloadLimit(kind)) {
    throw new Error('Invalid opening reader record');
  }
  const pts = Number(header.readBigInt64LE(8));
  const aux = Number(header.readBigInt64LE(16));
  if (!Number.isSafeInteger(pts) || !Number.isSafeInteger(aux)) throw new Error('Invalid opening reader timestamp');
  return { kind, payload: await readExact(stream, size, signal), pts, aux, key: header[1] === 1 };
}

export async function requireOpeningReaderEnd(stream, signal) {
  if (await readExact(stream, 1, signal, true)) throw new Error('Data after opening reader EOF');
}

// Private successor preparation. Bound the scan independently of the caller's cutoff.
const targetScanRecords = 128;
const pcmPts = sample => Math.round(sample * 1_000_000 / 48_000);

export function openingTarget(value) {
  const { pts, sample } = value ?? {};
  if (!Number.isSafeInteger(pts) || pts <= 0 || !Number.isSafeInteger(sample) ||
      sample <= 0 || sample > Math.floor(Number.MAX_SAFE_INTEGER / 1_000_000) || pcmPts(sample) !== pts) {
    throw new Error('Expected exact nonzero video PTS and corresponding PCM sample');
  }
  return Object.freeze({ pts, sample });
}

export async function readTargetOpening(reader, signal, target) {
  const records = [];
  let firstVideo, firstAudio;
  for (let scanned = 0; scanned < targetScanRecords && records.length < 4; scanned++) {
    signal.throwIfAborted();
    reader.stdin.write('N');
    let record = await readOpeningRecord(reader.stdout, signal);
    if (!record) break;
    if (record.kind === 'V') {
      if (!firstVideo) {
        if (record.pts < target.pts && record.aux < target.pts) continue;
        if (!record.key || record.pts !== target.pts || record.aux !== target.pts) {
          throw new Error('Target is not the exact independently decodable video boundary');
        }
        firstVideo = record;
      }
    } else if (!firstAudio) {
      const count = record.payload.length / 2;
      if (!Number.isInteger(count) || record.aux < 0 || record.pts !== pcmPts(record.aux)) {
        throw new Error('Invalid targeted PCM record');
      }
      if (record.aux + count <= target.sample) continue;
      if (record.aux > target.sample) throw new Error('Target PCM sample is missing');
      record = { ...record, pts: pcmPts(target.sample), aux: target.sample,
        payload: record.payload.subarray((target.sample - record.aux) * 2) };
      firstAudio = record;
    }
    records.push(record);
  }
  if (records.length !== 4 || !firstVideo || !firstAudio ||
      records.filter(record => record.kind === 'A').reduce((size, record) => size + record.payload.length, 0) < 960) {
    throw new Error('Target unavailable in the bounded opening scan');
  }
  return { records, origin: Object.freeze({ pts: firstVideo.pts, sample: firstAudio.aux }) };
}
