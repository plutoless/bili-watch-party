import { defaultOpeningRecords, openingPayloadLimit, validOpeningRecordCount } from './opening-reader-frame.js';

const write = (stream, bytes) => new Promise((resolve, reject) => {
  stream.write(bytes, error => error ? reject(error) : resolve());
});

function header(record) {
  const bytes = Buffer.alloc(24);
  bytes[0] = (record?.kind ?? 'E').charCodeAt(0);
  if (record) {
    if (record.payload.length === 0 || record.payload.length > openingPayloadLimit(record.kind)) throw new Error('Oversized media frame');
    bytes[1] = Number(record.key);
    bytes.writeUInt32LE(record.payload.length, 4);
    bytes.writeBigInt64LE(BigInt(record.pts), 8);
    bytes.writeBigInt64LE(BigInt(record.aux), 16);
  }
  return bytes;
}

// One credit transfers the profile-bound prepared batch. Continuation stays one record per credit.
export function connectOpeningMedia(child, cursor, authorized, lost, initialRecordCount = defaultOpeningRecords) {
  const controller = new AbortController();
  child.once('close', () => controller.abort());
  const media = child.stdio?.[3];
  const demand = child.stdio?.[4];
  const current = () => !controller.signal.aborted && authorized() === true;
  const failed = () => {
    if (!controller.signal.aborted) {
      controller.abort();
      lost();
    }
  };
  media?.on('error', failed);
  demand?.on('error', failed);

  async function send(record) {
    if (!current()) return false;
    await write(media, header(record));
    if (!record) return true;
    if (!current()) return false;
    await write(media, record.payload);
    return true;
  }

  async function relay() {
    if (!media || !demand || !validOpeningRecordCount(initialRecordCount) || cursor.records.length !== initialRecordCount) {
      throw new Error('Incomplete opening media transport');
    }
    let primed = false;
    for await (const credit of demand.iterator({ destroyOnReturn: false })) {
      if (!current()) return;
      if (credit.length !== 1 || credit[0] !== (primed ? 78 : 80)) throw new Error('Invalid opening media credit');
      if (!primed) {
        for (const record of cursor.records) {
          if (!await send(record)) return;
        }
        primed = true;
      } else {
        const record = await cursor.pull(controller.signal);
        if (!await send(record) || !record) return;
      }
    }
  }
  void relay().catch(failed);
}
