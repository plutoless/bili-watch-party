import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fstatSync, lstatSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

const profileId = '63d995c7225bce816295f87e0dca9a71d08780c5a73d025b58a91edc1e3d5bd7';
const abi = 'bookworm-arm64-node24.23.0-137-napi10-glibc2.36-libav59';
const loader = '/lib/ld-linux-aarch64.so.1';
const vendor = ['libagora_rtc_sdk.so', 'libagora-fdkaac.so', 'libagora-ffmpeg.so',
  'libagora-soundtouch.so', 'libaosl.so'];
const readerLibraries = ['libavformat.so.59', 'libavcodec.so.59', 'libavutil.so.57', 'libswresample.so.4'];
const keys = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const refuse = () => { throw new Error('Unapproved raw opening runtime or descriptor'); };

function run(file, args, options = {}) {
  const result = spawnSync(file, args, { env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    timeout: 1000, killSignal: 'SIGKILL', maxBuffer: 65536, encoding: 'utf8', ...options });
  if (result.error || result.status !== 0 || result.stderr !== '') refuse();
  return result.stdout;
}

function contract(artifacts, profile) {
  const bytes = readFileSync(artifacts['raw-profile.json']);
  const approved = JSON.parse(bytes);
  if (sha(bytes) !== profileId || approved.version !== 1 ||
      profile.publisherInput !== 'decoded-fd' || approved.windowMS !== undefined ||
      ['name', 'width', 'height', 'initialRecordCount', 'maxDurationMs', 'renewableAccess', 'publisherInput', 'roomPlaybackControls'].some(key => profile[key] !== approved[key]) ||
      profile.videoCodec !== 'h264' || profile.audioSampleRate !== 48000) refuse();
  return { approved, bytes };
}

export function verifyRuntime({ artifacts, profile, target }) {
  if (process.platform !== 'linux' || process.arch !== 'arm64' ||
      process.version !== 'v24.23.0' || process.versions.modules !== '137' || process.versions.napi !== '10' ||
      process.getuid() !== 1000 || target.abi !== abi) return false;
  const { approved, bytes } = contract(artifacts, profile);
  if (!readFileSync(artifacts.publisher).includes(bytes) ||
      sha(readFileSync(artifacts.reader)) !== approved.readerSha256 ||
      run('/usr/bin/getconf', ['GNU_LIBC_VERSION']).trim() !== 'glibc 2.36' ||
      !/^ffmpeg version 5\.1\.9-0\+deb12u1\b/m.test(run('/usr/bin/ffmpeg', ['-version'], { timeout: 3000 })) ||
      !/^ffprobe version 5\.1\.9-0\+deb12u1\b/m.test(run('/usr/bin/ffprobe', ['-version']))) return false;
  const directory = dirname(artifacts.publisher);
  for (const entry of ['publisher', 'reader', 'clock-binding.node', ...vendor]) {
    const rows = run(loader, ['--library-path', directory, '--list', artifacts[entry]]);
    const links = new Map([...rows.matchAll(/^\s*(\S+) => (\/\S+)/gm)].map(([, name, path]) => [name, path]));
    if (vendor.some(name => links.has(name) && links.get(name) !== artifacts[name])) return false;
    if (entry === 'publisher' && links.get('libagora_rtc_sdk.so') !== artifacts['libagora_rtc_sdk.so']) return false;
    if (entry === 'reader' && !readerLibraries.every(name => basename(links.get(name) ?? '') === name)) return false;
  }
  return true;
}

// The variant ID seals the verified sample aspect into the existing native
// startup grant. The browser only needs the corresponding reduced display ratio.
function variantID(sampleAspect, identity, target, geometry) {
  const fields = [profileId, sampleAspect];
  if (geometry) fields.push(geometry);
  if (target) fields.push('recovery', identity, target.pts, target.sample);
  return sha(fields.join('\n'));
}
function displayRatio(width, height, sampleAspect) {
  const [numerator, denominator] = sampleAspect.split(':').map(Number);
  const w = width * numerator, h = height * denominator;
  let a = w, b = h;
  while (b) [a, b] = [b, a % b];
  return `${w / a}:${h / a}`;
}
export function rawDisplayAspect(id, artifacts, profile, identity, target) {
  const { approved } = contract(artifacts, profile);
  for (const aspect of approved.sampleAspects) {
    if (variantID(aspect, identity, target) === id) {
      return aspect === '1:1' ? null : displayRatio(approved.width, approved.height, aspect);
    }
  }
}

export function prepareProfile({ input, records, artifacts, profile, duration }) {
  const { approved } = contract(artifacts, profile);
  const exact = stat => stat.isFile() && keys.map(key => stat[key]).join(':') === input.sourceIdentity;
  const stillSame = () => exact(fstatSync(input.sourceFd, { bigint: true })) && exact(lstatSync(input.mediaPath, { bigint: true }));
  const target = input.target;
  if (!stillSame() || !Number.isFinite(duration) || duration <= 0 ||
      (approved.renewableAccess !== true && duration * 1000 > approved.maxDurationMs) || records?.length !== approved.initialRecordCount ||
      records[0]?.kind !== 'V' || !records[0].key || records[0].pts !== 0 ||
      !records.some(row => row.kind === 'A' && row.aux === 0 && row.pts === 0 && row.payload.length >= 960)) refuse();
  if (target !== undefined && (!Number.isSafeInteger(target?.sample) || target.sample <= 0 ||
      !Number.isSafeInteger(target.pts) || target.pts <= 0 || target.pts !== Math.round(target.sample * 1_000_000 / 48_000) ||
      target.pts >= duration * 1_000_000)) refuse();
  const { streams } = JSON.parse(run('/usr/bin/ffprobe', ['-v', 'error', '-protocol_whitelist', 'file',
    '-f', 'mov', '-enable_drefs', '0', '-show_streams', '-of', 'json', '/proc/self/fd/3'],
  { stdio: ['ignore', 'pipe', 'pipe', input.sourceFd], timeout: 10_000 }));
  const video = streams.filter(stream => stream.codec_type === 'video');
  const audio = streams.filter(stream => stream.codec_type === 'audio');
  const { width, height } = video[0] ?? {};
  const geometryOK = approved.nativeVideo ? [width, height].every(n => Number.isInteger(n) && n >= 2 && n % 2 === 0) &&
    Math.max(width, height) <= 1280 && Math.min(width, height) <= 720 : width === profile.width && height === profile.height;
  if (video.length !== 1 || audio.length !== 1 || video[0].codec_name !== 'h264' ||
      !geometryOK ||
      video[0].pix_fmt !== 'yuv420p' || !approved.nativeVideo && !(approved.sourceFrameRates ?? [approved.sourceFrameRate]).includes(video[0].r_frame_rate) ||
      video[0].side_data_list?.some(side => side.side_data_type === 'Display Matrix') ||
      video[0].start_pts !== 0 || audio[0].start_pts !== 0 || !stillSame()) refuse();
  const declared = video[0].sample_aspect_ratio;
  const aspect = declared ?? '1:1';
  if (!approved.sampleAspects.includes(aspect) || declared && !/^([1-9]\d{0,3}):([1-9]\d{0,3})$/.test(declared) ||
      video[0].display_aspect_ratio !== undefined &&
        video[0].display_aspect_ratio !== displayRatio(width, height, aspect) ||
      aspect !== '1:1' && video[0].display_aspect_ratio === undefined) refuse();
  const [num, den] = String(video[0].time_base).split('/').map(Number);
  const endPTS = Math.round(video[0].duration_ts * num / den * 1e6);
  if (approved.nativeVideo && (!Number.isSafeInteger(endPTS) || endPTS <= 0)) refuse();
  // The installed source generation carries the importer’s verification.
  // Both clock bounds come from this exact read-only source descriptor.
  let displayEndPTS;
  if (approved.nativeVideo && input.verifiedAudioTail === true) {
    const [audioNum, audioDen] = String(audio[0].time_base).split('/').map(Number);
    displayEndPTS = Math.round(audio[0].duration_ts * audioNum / audioDen * 1e6);
    if (!Number.isSafeInteger(displayEndPTS) || displayEndPTS <= endPTS || displayEndPTS - endPTS > 2_000_000) refuse();
  }
  const geometry = width + 'x' + height + '\n' + endPTS + (displayEndPTS ? '\n' + displayEndPTS : '');
  const id = variantID(aspect, input.sourceIdentity, target, approved.nativeVideo && geometry);
  return approved.nativeVideo ? { id, width, height, endPTS, displayEndPTS, displayAspect: aspect === '1:1' ? null : displayRatio(width, height, aspect) } : id;
}
