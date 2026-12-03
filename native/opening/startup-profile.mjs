import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fstatSync } from 'node:fs';
import { withoutAgoraCredentials } from '../../src/agora-rtc.js';
import { openingSourceIdentity } from '../../src/opening-native.js';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const descriptorFields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
const scopeFields = ['roomId', 'attempt', 'mediaPath', 'inputDir'];
const codecFields = ['codec_name', 'profile', 'level', 'pix_fmt', 'width', 'height',
  'sample_aspect_ratio', 'extradata_hash'];
const same = (left, right, fields) => fields.every(field => left?.[field] === right?.[field]);

export function probeOpeningKey(bytes) {
  const result = spawnSync('ffprobe', ['-v', 'error', '-protocol_whitelist', 'pipe', '-f', 'h264',
    '-select_streams', 'v:0', '-show_entries', 'stream=' + codecFields.join(',') + ':frame=key_frame,pict_type',
    '-show_data_hash', 'sha256', '-show_frames', '-read_intervals', '%+#1', '-of', 'json', 'pipe:0'],
  { input: bytes, env: withoutAgoraCredentials(), timeout: 3_000, killSignal: 'SIGKILL', maxBuffer: 65_536 });
  if (result.error || result.status !== 0 || result.stderr.length) throw new Error('First-key probe failed');
  const { frames, streams } = JSON.parse(result.stdout);
  const video = streams?.[0];
  if (frames?.length !== 1 || frames[0].key_frame !== 1 || frames[0].pict_type !== 'I' ||
      video?.codec_name !== 'h264' || !/^SHA256:[a-f0-9]{64}$/.test(video.extradata_hash)) {
    throw new Error('Expected an independently decodable H.264 key');
  }
  return Object.freeze(Object.fromEntries(codecFields.map(field => [field, video[field]])));
}

// The owner supplies the admitted descriptor, trusted source attestation and
// approved matching neutral plan. These are private startup inputs.
export function createDescriptorProfileStartup({ admitted, receipt, configured, neutral, verifyAttestedBytes, acquire }) {
  const expected = Object.freeze({ key: Object.freeze({ ...receipt.key }),
    video: Object.freeze({ ...receipt.video }), pcm: Object.freeze({ ...receipt.pcm }), terminal: Object.freeze({ ...receipt.terminal }),
    ...(receipt.sourceSha256 && { sourceSha256: receipt.sourceSha256 }) });
  const owned = Object.freeze({ ...admitted });
  const geometry = Object.freeze({ ...configured });
  const neutralIdentity = Object.freeze({ video: neutral.videoHash, pcm: neutral.pcmHash });
  let prepared;

  function checkOwned(input) {
    if (!same(input, owned, ['roomId', 'attempt', 'mediaPath', 'sourceFd', 'sourceIdentity'])) {
      throw new Error('Foreign import attempt or descriptor');
    }
    const stat = fstatSync(input.sourceFd, { bigint: true });
    if (!stat.isFile() || descriptorFields.map(field => stat[field]).join(':') !== owned.sourceIdentity ||
        openingSourceIdentity(owned.mediaPath) !== owned.sourceIdentity) {
      throw new Error('Admitted descriptor changed');
    }
  }

  function checkOpening(records) {
    const key = records.find(record => record.kind === 'V');
    if (!key?.key || key.pts !== expected.key.pts || key.aux !== expected.key.dts ||
        sha256(key.payload) !== expected.key.sha256) throw new Error('Prepared source key changed');
    const pcm = records.find(record => record.kind === 'A');
    if (!pcm || pcm.pts !== expected.pcm.firstPTS || pcm.aux !== expected.pcm.firstSample ||
        sha256(pcm.payload) !== expected.pcm.firstSha256) throw new Error('Prepared source PCM changed');
    return key;
  }

  function checkNeutral() {
    if (sha256(neutral.video) !== neutralIdentity.video || sha256(neutral.pcm) !== neutralIdentity.pcm ||
        neutral.pcm.length !== 960 || neutral.pcm.some(sample => sample !== 0)) {
      throw new Error('Prepared neutral identity changed');
    }
  }

  return {
    inspectPrepared(input, records) {
      if (prepared) throw new Error('Startup profile already prepared');
      checkOwned(input);
      if (verifyAttestedBytes(owned.sourceFd, expected.sourceSha256) !== true) {
        throw new Error('Source endpoint attestation does not cover the admitted bytes');
      }
      const key = checkOpening(records);
      const video = probeOpeningKey(key.payload);
      if (!same(video, expected.video, codecFields)) throw new Error('Source codec configuration changed');
      if (!same(video, geometry, ['width', 'height'])) throw new Error('Unsupported configured geometry');
      const { videoLastPTS, videoEndUS, pcmEndSample } = expected.terminal;
      if (![videoLastPTS, videoEndUS, pcmEndSample].every(Number.isSafeInteger) ||
          videoLastPTS < key.pts || videoEndUS <= videoLastPTS || pcmEndSample < 480) {
        throw new Error('Missing exact terminal evidence');
      }
      checkNeutral();
      if (!same(video, probeOpeningKey(neutral.video), codecFields)) {
        throw new Error('Prepared neutral codec configuration differs from source');
      }
      checkOwned(input);
      prepared = { ...owned, inputDir: input.inputDir, profile: Object.freeze({
        source: expected, neutral: neutralIdentity, configured: geometry, sourceIdentity: owned.sourceIdentity,
      }) };
    },
    spawnPublisher(scope, cursor) {
      const exact = prepared;
      prepared = undefined;
      if (!exact || !same(scope, exact, scopeFields)) throw new Error('No exact prepared startup profile');
      checkOwned(exact);
      checkOpening(cursor.records);
      checkNeutral();
      return acquire(scope, { ...cursor, profile: exact.profile,
        neutral: { video: Buffer.from(neutral.video), pcm: Buffer.from(neutral.pcm) } });
    },
  };
}
