import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { addAbortSignal } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

const cacheControl = 'public, no-store';
const uploadTimeoutMs = 15 * 60_000;

const strongETag = value => typeof value === 'string' && /^"[!#-~]+"$/.test(value);
const mediaType = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const contentCoding = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:\s*,\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+)*$/;

function checkOpeningReceipt({ key, etag, size, sha256 }) {
  if (typeof key !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(key) ||
      !strongETag(etag) ||
      !Number.isSafeInteger(size) || size < 1 ||
      typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new TypeError('Invalid opening object receipt');
  }
}

export function configuredR2Media(env, webOrigin) {
  const {
    R2_ACCOUNT_ID: account, R2_BUCKET: bucket, R2_ACCESS_KEY_ID: accessKeyId,
    R2_SECRET_ACCESS_KEY: secretAccessKey, MEDIA_ORIGIN: publicOrigin,
  } = env;
  if (![account, bucket, accessKeyId, secretAccessKey, publicOrigin].some(Boolean)) return;
  const origin = URL.parse(publicOrigin ?? '');
  if (!/^[0-9a-f]{32}$/.test(account ?? '') ||
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket ?? '') ||
      !accessKeyId || !secretAccessKey || !webOrigin || origin?.protocol !== 'https:' ||
      origin.origin !== publicOrigin || !/^[a-z0-9.-]+$/.test(origin.hostname) ||
      [env.PUBLIC_ORIGIN, webOrigin].includes(publicOrigin)) {
    throw new Error('R2 配置无效。请配置专用桶、写入凭据及独立的 HTTPS MEDIA_ORIGIN。');
  }
  return createR2Media({
    endpoint: 'https://' + account + '.r2.cloudflarestorage.com', bucket,
    credentials: { accessKeyId, secretAccessKey }, publicOrigin, webOrigin,
  });
}

export function createR2Media({ endpoint, bucket, credentials, publicOrigin, webOrigin }) {
  const client = new S3Client({
    endpoint, credentials, region: 'auto', forcePathStyle: true, maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED',
  });
  const url = key => publicOrigin + '/' + key + '.mp4';
  const object = key => ({ Bucket: bucket, Key: key + '.mp4' });

  async function head(key, signal) {
    const timeout = AbortSignal.timeout(5000);
    try {
      return await client.send(new HeadObjectCommand(object(key)), {
        abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      if (error.$metadata?.httpStatusCode === 404) return null;
      throw error;
    }
  }

  async function* verifiedOpeningBytes({ key, etag, size, sha256 }, signal) {
    const result = await client.send(new GetObjectCommand({ ...object(key), IfMatch: etag }), {
      abortSignal: signal,
    });
    const body = result.Body;
    try {
      if (!body || result.$metadata.httpStatusCode !== 200 || result.ETag !== etag ||
          result.ContentLength !== size || result.ContentType !== 'video/mp4' ||
          result.ContentRange || (result.ContentEncoding && result.ContentEncoding !== 'identity')) {
        throw new Error('Opening object metadata did not match its receipt');
      }
      const digest = createHash('sha256');
      let received = 0;
      for await (const chunk of addAbortSignal(signal, body)) {
        received += chunk.length;
        if (received > size) throw new Error('Opening object exceeded its byte count');
        digest.update(chunk);
        yield chunk;
      }
      signal.throwIfAborted();
      if (received !== size || digest.digest('hex') !== sha256) {
        throw new Error('Opening object byte count or digest did not match its receipt');
      }
    } finally {
      body?.destroy();
    }
  }

  return {
    origin: publicOrigin,
    url,
    async exists(key) {
      return (await head(key)) !== null;
    },
    async inspectOpeningSource(receipt) {
      checkOpeningReceipt(receipt);
      const object = await head(receipt.key);
      if (!object) return false;
      // Incomplete HEAD responses cannot prove a replacement.
      if (object.$metadata?.httpStatusCode !== 200 || object.ContentRange !== undefined || !strongETag(object.ETag) ||
          !Number.isSafeInteger(object.ContentLength) || object.ContentLength < 0 ||
          (typeof object.ContentType !== 'string' || !mediaType.test(object.ContentType)) ||
          (object.ContentEncoding !== undefined &&
            (typeof object.ContentEncoding !== 'string' || !contentCoding.test(object.ContentEncoding)))) {
        return undefined;
      }
      return object.ETag === receipt.etag && object.ContentLength === receipt.size &&
        object.ContentType === 'video/mp4' && (!object.ContentEncoding || object.ContentEncoding === 'identity');
    },
    // The trusted receipt describes the completed import before its local copy
    // was removed. A remote HEAD cannot supply the expected content identity.
    async materializeOpeningSource(receipt, inputDir, signal) {
      checkOpeningReceipt(receipt);
      signal.throwIfAborted();
      const path = join(inputDir, 'source.mp4');
      let file;
      try {
        file = await open(path, 'wx', 0o600);
        await pipeline(verifiedOpeningBytes(receipt, signal), file.createWriteStream(), { signal });
        signal.throwIfAborted();
        return path;
      } catch (error) {
        if (file) {
          try {
            await file.close();
            await rm(path, { force: true });
          } catch (cleanup) {
            throw new AggregateError([error, cleanup], 'Unable to remove the incomplete opening object');
          }
        }
        throw error;
      }
    },
    async publish(key, path, signal, { verifyOpening = false } = {}) {
      const { size } = await stat(path);
      let existing = await head(key, signal);
      let uploaded;
      if (!existing) {
        const body = createReadStream(path);
        try {
          uploaded = await client.send(new PutObjectCommand({
            ...object(key), Body: body, ContentLength: size, ContentType: 'video/mp4',
            CacheControl: cacheControl, IfNoneMatch: '*',
          }), { abortSignal: AbortSignal.any([signal, AbortSignal.timeout(uploadTimeoutMs)]) });
        } catch (error) {
          if (error.$metadata?.httpStatusCode !== 412) throw error;
          // A previous upload can commit after this attempt's HEAD.
          existing = await head(key, signal);
          if (!existing) throw error;
        } finally {
          body.destroy();
        }
      }
      if (existing && (existing.ContentLength !== size || existing.ContentType !== 'video/mp4')) {
        throw new Error('成品对象与待上传文件不匹配。');
      }

      const response = await fetch(url(key), {
        headers: { Range: 'bytes=0-0', ...(webOrigin ? { Origin: webOrigin } : {}) },
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      });
      try {
        const cors = response.headers.get('access-control-allow-origin');
        if (response.status !== 206 || response.headers.get('content-range') !== 'bytes 0-0/' + size ||
            response.headers.get('content-length') !== '1' ||
            response.headers.get('content-type') !== 'video/mp4' ||
            (webOrigin && cors !== webOrigin && cors !== '*')) {
          throw new Error('成品无法从公开媒体域读取。');
        }
        if ((await response.arrayBuffer()).byteLength !== 1) throw new Error('成品读取不完整。');
      } finally {
        if (!response.bodyUsed) await response.body?.cancel();
      }
      if (verifyOpening) {
        const verifying = AbortSignal.any([signal, AbortSignal.timeout(uploadTimeoutMs)]);
        const digest = createHash('sha256');
        for await (const chunk of createReadStream(path, { signal: verifying })) digest.update(chunk);
        const receipt = { key, size, etag: (existing ?? uploaded).ETag, sha256: digest.digest('hex') };
        checkOpeningReceipt(receipt);
        // An existing key may be the result of a lost PUT response. Its size
        // and ETag select the candidate. Only matching the local digest seals it.
        for await (const chunk of verifiedOpeningBytes(receipt, verifying)) {
          // Verify without retaining another copy on disk.
        }
        return receipt;
      }
    },
  };
}
