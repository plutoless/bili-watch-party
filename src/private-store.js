import { createReadStream } from 'node:fs';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { stat } from 'node:fs/promises';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export function configuredPrivateStore(env) {
  const {
    PRIVATE_SOURCE_S3_ENDPOINT: endpoint, PRIVATE_SOURCE_S3_BUCKET: bucket,
    PRIVATE_SOURCE_S3_REGION: region, PRIVATE_SOURCE_S3_ACCESS_KEY_ID: accessKeyId,
    PRIVATE_SOURCE_S3_SECRET_ACCESS_KEY: secretAccessKey,
  } = env;
  if (![endpoint, bucket, region, accessKeyId, secretAccessKey].some(Boolean)) return;
  const url = URL.parse(endpoint ?? '');
  if (url?.protocol !== 'https:' || url.origin !== endpoint ||
      !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket ?? '') ||
      bucket === env.R2_BUCKET || endpoint === env.MEDIA_ORIGIN || !accessKeyId || !secretAccessKey) {
    throw new Error('Invalid private source S3 configuration');
  }
  const client = new S3Client({
    endpoint, region: region || 'auto', credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true, maxAttempts: 1, requestChecksumCalculation: 'WHEN_REQUIRED',
  });
  const object = key => {
    if (!/^bwp\/private-sources\/v1\/BV[0-9A-Za-z]{10}\/[1-9][0-9]*\/[0-9a-f-]{36}\.mp4$/.test(key)) {
      throw new Error('Invalid private source key');
    }
    return { Bucket: bucket, Key: key };
  };
  const send = (command, signal) => client.send(command, {
    abortSignal: AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]),
  });
  return {
    identity: endpoint + '/' + bucket,
    async put(key, path, signal, { repair }) {
      const size = (await stat(path)).size;
      const body = createReadStream(path);
      try {
        await send(new PutObjectCommand({
          ...object(key), Body: body, ContentLength: size, ContentType: 'video/mp4', CacheControl: 'private, no-store',
          ...(!repair && { IfNoneMatch: '*' }),
        }), signal);
        return true;
      } catch (error) {
        // A previous PUT can have committed even if its reply was lost.
        if (error.$metadata?.httpStatusCode !== 412) throw error;
        return false;
      } finally { body.destroy(); }
    },
    signRead: key => getSignedUrl(client, new GetObjectCommand(object(key)), { expiresIn: 240 }),
    async get(key, signal) {
      return (await send(new GetObjectCommand(object(key)), signal)).Body;
    },
    async remove(key, signal) { await send(new DeleteObjectCommand(object(key)), signal); },
    close() { client.destroy(); },
  };
}
