import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const [phase, inputs, output] = process.argv.slice(2);
const bundle = join(output, 'bundle');
const read = path => readFileSync(path, 'utf8');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fileHash = path => digest(readFileSync(path));
const write = (path, value) => writeFileSync(path, value, { flag: 'wx' });
const manifestPath = join(bundle, 'runtime.json');
const abi = 'bookworm-x64-node24.23.0-137-napi10-glibc2.36-libav59';
function replaceOnce(text, before, after) {
  if (text.split(before).length !== 2) throw new Error('Unexpected pinned source');
  return text.replace(before, after);
}
if (phase === 'build') {
  const raw = JSON.parse(read(join(inputs, 'publisher/raw-profile.json')));
  raw.name = 'decoded-source-x64';
  raw.sourceFrameRates = [raw.sourceFrameRate, '30/1', '25/1', '24/1', '24000/1001'];
  raw.nativeVideo = true;
  delete raw.sourceFrameRate;
  delete raw.maxDurationMs;
  raw.renewableAccess = true;
  raw.readerSha256 = fileHash(join(bundle, 'reader'));
  const bytes = JSON.stringify(raw) + '\n';
  write(join(bundle, 'raw-profile.json'), bytes);
  let profile = read(join(inputs, 'profile.mjs'));
  for (const [from, to] of [
    ['63d995c7225bce816295f87e0dca9a71d08780c5a73d025b58a91edc1e3d5bd7', digest(bytes)],
    ['bookworm-arm64-node24.23.0-137-napi10-glibc2.36-libav59', abi],
    ["process.arch !== 'arm64'", "process.arch !== 'x64'"],
    ['/lib/ld-linux-aarch64.so.1', '/lib64/ld-linux-x86-64.so.2'],
  ]) profile = replaceOnce(profile, from, to);
  write(join(bundle, 'profile.mjs'), profile);
} else if (phase === 'seal') {
  const profileBytes = readFileSync(join(bundle, 'raw-profile.json'));
  const raw = JSON.parse(profileBytes);
  const { name, width, height, initialRecordCount, renewableAccess, publisherInput, roomPlaybackControls } = raw;
  if (readFileSync(join(bundle, 'publisher')).indexOf(profileBytes) < 0) {
    throw new Error('Publisher lacks the sealed profile');
  }
  const names = readdirSync(bundle).sort();
  if (names.join(',') !== 'clock-binding.node,libagora-fdkaac.so,libagora-ffmpeg.so,libagora-soundtouch.so,libagora_rtc_sdk.so,libaosl.so,profile.mjs,publisher,raw-profile.json,reader') {
    throw new Error('Unexpected runtime members');
  }
  const manifest = {
    version: 1, target: { platform: 'linux', arch: 'x64', abi },
    profile: { name, width, height, initialRecordCount, renewableAccess, videoCodec: 'h264',
      audioSampleRate: 48000, publisherInput, roomPlaybackControls },
    files: Object.fromEntries(names.map(name => [name, fileHash(join(bundle, name))])),
  };
  write(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  write(join(output, 'runtime.sha256'), fileHash(manifestPath) + '\n');
} else {
  throw new Error('Unknown recipe phase');
}
