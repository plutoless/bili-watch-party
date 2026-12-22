import { createHash } from 'node:crypto';
import { mkdtemp, open, rename, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';

// Read grants expire independently of the Room. Never follow a redirected grant.
export async function stageMovie({ root, origin, signal, read, size, digest, progress, fetch = globalThis.fetch }) {
  if (!Number.isSafeInteger(size) || size <= 0 || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid object');
  const { bavail, bsize } = await statfs(root);
  if (size > bavail * bsize) throw new Error('Insufficient media space');
  const dir = await mkdtemp(join(root, 'film-'));
  const close = () => rm(dir, { recursive: true, force: true });
  const path = join(dir, 'source.mp4');
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted();
      const url = new URL(await read());
      if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password)
        throw new Error('Invalid origin');
      const idle = new AbortController();
      const transfer = AbortSignal.any([signal, idle.signal]);
      const stall = setTimeout(() => idle.abort(), 60000);
      try {
        const response = await fetch(url, { redirect: 'error', signal: transfer });
        if (response.status !== 200) {
          await response.body?.cancel();
          if (attempt === 0 && [401, 403].includes(response.status)) continue;
          throw new Error('Source unavailable');
        }
        const file = await open(path + '.part', 'wx', 0o600);
        const hash = createHash('sha256');
        let bytes = 0,
          reported = 0;
        try {
          for await (const chunk of response.body) {
            signal.throwIfAborted();
            stall.refresh();
            bytes += chunk.length;
            if (bytes > size) throw new Error('Oversized source');
            hash.update(chunk);
            await file.writeFile(chunk);
            if (Date.now() - reported >= 1000) {
              reported = Date.now();
              progress?.(bytes);
            }
          }
        } finally {
          await file.close();
        }
        signal.throwIfAborted();
        if (size !== bytes || hash.digest('hex') !== digest) throw new Error('Invalid source');
        await rename(path + '.part', path);
        return { path, close };
      } finally {
        clearTimeout(stall);
      }
    }
  } catch (error) {
    await close();
    throw error;
  }
}
