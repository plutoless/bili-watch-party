import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { configuredPrivateStore } from '../../src/private-store.js';

// Separate test bucket. Never default to the service credentials.
export function trialStore(env) {
  const config = {};
  for (const name of ['ENDPOINT', 'BUCKET', 'REGION', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY']) {
    config['PRIVATE_SOURCE_S3_' + name] = env['TRIAL_S3_' + name];
  }
  if (!env.TRIAL_S3_BUCKET || env.TRIAL_S3_BUCKET === env.PRIVATE_SOURCE_S3_BUCKET ||
      env.TRIAL_S3_BUCKET === env.R2_BUCKET) throw Error('Separate trial bucket required');
  return configuredPrivateStore(config, async (client, command) => {
    const url = await getSignedUrl(client, command, { expiresIn: 240 });
    if (new URL(url).origin !== config.PRIVATE_SOURCE_S3_ENDPOINT) throw Error('Unexpected store');
    return url;
  });
}
