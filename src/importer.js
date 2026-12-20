import { downloadProgress } from './download-progress.js';
import { coverUrl } from './cover.js';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, renameSync } from 'node:fs';
import { openingSourceIdentity } from './opening-native.js';
import { rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

import { delayedAacStart, knownProperty, nativeGeometry, needsColorConversion, videoMismatch } from './decoded-video.js';
import { legacyOpeningVideoBytes, maxOpeningVideoBytes } from './opening-reader-frame.js';

const run = promisify(execFile);
const bilibiliApi = 'https://api.bilibili.com';
const sourceHosts = new Set(['www.bilibili.com', 'm.bilibili.com', 'bilibili.com']);
const cdnDomain = /(?:^|\.)(?:bilivideo\.com|bilivideo\.cn)$/;
const akamaiCdnHost = 'upos-hz-mirrorakam.akamaized.net';
const trackLimit = 512 * 1024 * 1024;
const accessStatuses = new Set([401, 403, 404, 410, 451]);

const failures = {
  invalid: ['请输入 B 站投稿视频链接，例如 https://www.bilibili.com/video/BV1TDyazeEuY。', false],
  part: ['该视频没有这个分 P，请在 B 站确认分 P 后重新提交。', false],
  access: ['B 站未开放此视频的公开访问。请在未登录的浏览器中确认可看正片，或换一条公开链接。', true],
  codec: ['播放器无法解码这段视频的音频或画面格式。', false],
  'missing-tracks': ['该分 P 没有可用的完整音轨和画面。', false],
  format: ['该视频未提供完整、兼容的音画。请选择能公开播放的普通投稿。', false],
  limit: ['视频文件超出导入大小上限。', false],
  network: ['暂时无法从 B 站获取视频。请稍后在此房间重试。', true],
  processing: ['视频准备未完成，暂时无法确认原因。请稍后重试。', true],
  publication: ['暂时无法发布视频。请检查 R2 写入和公开媒体域设置，然后重试。', true],
  'media-expired': ['公开视频已过期。房主可以重新导入。', true],
  'repair-unavailable': ['暂时无法读取此房间已处理的视频。请稍后重试播放器。', true],
  'repair-failed': ['视频处理未能完成，原文件已保留。请房主返回首页选择其他视频。', false],
  interrupted: ['导入因服务重启而中断。请在此房间重试。', true],
};

export class ImportError extends Error {
  constructor(code) {
    const [message, retryable] = failures[code];
    super(message);
    this.code = code;
    this.retryable = retryable;
  }

  toJSON() {
    return { code: this.code, message: this.message, retryable: this.retryable };
  }
}

export function parseSource(input) {
  if (typeof input !== 'string' || input.length > 2048) throw new ImportError('invalid');
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    throw new ImportError('invalid');
  }
  const video = /^\/video\/(BV[0-9A-Za-z]{10})\/?$/.exec(url.pathname);
  const parts = url.searchParams.getAll('p');
  const part = Number(parts[0] ?? 1);
  if (!['https:', 'http:'].includes(url.protocol) || !sourceHosts.has(url.hostname) ||
      url.port || url.username || url.password || !video || parts.length > 1 ||
      (parts.length === 1 && !/^[0-9]+$/.test(parts[0])) ||
      !Number.isSafeInteger(part) || part < 1) {
    throw new ImportError('invalid');
  }
  return { bvid: video[1], part };
}

function videoUrl({ bvid, part }) {
  return 'https://www.bilibili.com/video/' + bvid + '?p=' + part;
}

function cdnUrl(input) {
  if (typeof input !== 'string' || !URL.canParse(input)) return null;
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      !(cdnDomain.test(url.hostname) || url.hostname === akamaiCdnHost)) return null;
  return url;
}

function requestedRange(range, prefixBytes) {
  const fields = /^bytes 0-(\d+)\/([1-9]\d*)$/.exec(range ?? '');
  if (!fields) return null;
  const size = Number(fields[2]);
  const bytes = Math.min(size, prefixBytes ?? size);
  return Number.isSafeInteger(size) && Number(fields[1]) === bytes - 1 ? { bytes, size } : null;
}

function pictureCoverage(decode, presentation, duration) {
  if (!Number.isSafeInteger(duration) || duration <= 0) return false;
  // MOV stores time-to-sample deltas in decode order. FFprobe 5.1 can
  // report their average as packet.duration; read the actual table clock.
  const widths = decode.map((dts, i) => (decode[i + 1] ?? decode[0] + duration) - dts);
  if (widths.some(ticks => ticks <= 0)) return false;
  const widthAt = new Map(presentation.map((pts, i) => [pts, widths[i]]));
  const order = [...presentation].sort((a, b) => a - b);
  if (order[0] !== 0 || widthAt.size !== order.length) return false;
  const displayed = order.map((pts, i) => (order[i + 1] ?? duration) - pts);
  if (displayed.every((ticks, i) => ticks === widthAt.get(order[i]))) return true;

  // B-frame decode can assign the next display slot to an earlier packet.
  // Prove the shared, ordered clock after decoder preroll. Once DTS runs
  // out, each remaining picture must cover its own final display interval.
  const first = decode.indexOf(0);
  if (first <= 0 || presentation.every((pts, i) => pts === order[i])) return false;
  const last = decode.length - first - 1;
  if (!order.every((pts, i) => (i > last || pts === decode[first + i]) &&
      (i < last || displayed[i] === widthAt.get(pts)))) return false;
  widths.sort((a, b) => a - b);
  displayed.sort((a, b) => a - b);
  return widths.every((ticks, i) => ticks === displayed[i]);
}

async function probePreparedSource(path, duration, signal, { ffprobe = 'ffprobe', env, legacy = false } = {}) {
  const { stdout, stderr } = await run(ffprobe, [
    '-v', 'error', '-protocol_whitelist', 'file', ...(legacy ? ['-count_packets'] : []),
    '-show_entries', 'stream=codec_name,codec_type,duration,nb_frames,nb_read_packets:format=duration', '-of', 'json', path,
  ], { env, signal, timeout: legacy ? 120_000 : 30_000 });
  return preparedDuration(JSON.parse(stdout), duration, stderr, legacy);
}

function preparedDuration(media, duration, stderr, legacy = false) {
  if (stderr || !(Number(media.format?.duration) > 0)) throw new ImportError('format');
  for (const [type, codec] of [['video', 'h264'], ['audio', 'aac']]) {
    const stream = media.streams?.find(item => item.codec_type === type && item.codec_name === codec);
    const seconds = Number(stream?.duration);
    if (!(seconds > 0) || seconds < duration - 2 || legacy &&
        (!(Number(stream.nb_frames) > 0) || stream.nb_read_packets !== stream.nb_frames)) {
      throw new ImportError('format');
    }
  }
  return Number(media.format.duration);
}

export const probeLegacySource = (path, duration, signal, options) =>
  probePreparedSource(path, duration, signal, { ...options, legacy: true });

function videoPriority(track, rates) {
  const avc = track.codecs?.startsWith('avc1.');
  const rate = String(track.frameRate ?? track.frame_rate).replace(/^(\d+)$/, '$1/1').replace(/^29\.970?$/, '30000/1001');
  if (avc && track.width === 852 && track.height === 480 && rates.includes(rate)) return 0;
  if (track.id <= 32) return avc ? 1 : 2;
  return 3;
}

export function createImporter({ fetch: request = fetch, ffmpeg = 'ffmpeg', ffprobe = 'ffprobe', env, runtime,
  supports25Fps = runtime?.supports25Fps ?? false, nativeVideo = runtime?.nativeVideo ?? false,
  supportsAudioTail = runtime?.supportsAudioTail ?? false } = {}) {
  const supportsAudioGaps = nativeVideo && runtime?.supportsAudioGaps === true;
  const openingVideoLimit = runtime?.openingVideoLimit ?? maxOpeningVideoBytes;
  async function upstream(url, options, signal) {
    try {
      return await request(url, {
        ...options,
        redirect: 'manual',
        signal,
      });
    } catch {
      throw new ImportError('network');
    }
  }

  async function api(path, params, referer, signal) {
    const url = new URL(path, bilibiliApi);
    url.search = new URLSearchParams(params).toString();
    const response = await upstream(url, { headers: { Referer: referer } },
      AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
    if (!response.ok) {
      await response.body?.cancel();
      if (accessStatuses.has(response.status)) throw new ImportError('access');
      throw new ImportError('network');
    }
    let result;
    try {
      result = await response.json();
    } catch {
      throw new ImportError('network');
    }
    if (result?.code === 0 && result.data) return result.data;
    if ([-101, -403, -404, 62002, 62004, 10015002].includes(result?.code)) {
      throw new ImportError('access');
    }
    throw new ImportError('network');
  }

  async function downloadCandidate(url, destination, referer, budget, transfer, { prefixBytes, onComplete, kind, update }) {
    const timeout = new AbortController();
    const signal = AbortSignal.any([budget, timeout.signal]);
    const expire = () => timeout.abort();
    let timer = setTimeout(expire, 30_000);
    try {
      for (let redirects = 0; redirects <= 2; redirects++) {
        const headers = { Referer: referer, Range: prefixBytes ? 'bytes=0-' + (prefixBytes - 1) : 'bytes=0-', 'Accept-Encoding': 'identity' };
        const response = await upstream(url, { headers }, signal);
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get('location');
          await response.body?.cancel();
          url = location && URL.canParse(location, url) ? cdnUrl(new URL(location, url).href) : null;
          if (!url) break;
          continue;
        }
        const range = response.status === 206
          ? requestedRange(response.headers.get('content-range'), prefixBytes) : null;
        if ((response.status !== 200 && range === null) || !response.body) {
          await response.body?.cancel();
          throw new ImportError(accessStatuses.has(response.status) ? 'access' : 'network');
        }
        const encoded = (response.headers.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity';
        if (range && range.bytes < range.size && encoded) {
          await response.body.cancel();
          throw new ImportError('network');
        }
        const length = response.headers.get('content-length');
        const remaining = Math.min(trackLimit, transfer?.remaining ?? trackLimit);
        if (Number(length) > remaining || range?.size > trackLimit || range?.bytes > remaining) {
          await response.body.cancel();
          throw new ImportError('limit');
        }
        const total = range?.size ?? Number(length);
        // A CDN may ignore a probe range and send the entire track.
        const complete = !range || range.bytes === range.size;
        const meter = complete && downloadProgress(kind,
          !encoded && Number.isSafeInteger(total) && total > 0 ? total : undefined);
        if (meter) update({ status: 'downloading', readDownload: meter.read });
        const hash = onComplete && createHash('sha256');
        let size = 0;
        const limit = new Transform({
          transform(chunk, encoding, callback) {
            if (chunk.length > 0) {
              clearTimeout(timer);
              timer = setTimeout(expire, 60_000);
              size += chunk.length;
              if (meter) meter.add(chunk.length);
              hash?.update(chunk);
              if (transfer) transfer.remaining -= chunk.length;
            }
            if (size > remaining || range && size > range.bytes) callback(new ImportError('limit'));
            else callback(null, chunk);
          },
        });
        await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(destination, { mode: 0o600 }), { signal });
        // Fetch decodes compressed bodies. Content-Length then measures wire bytes.
        if (size > 0 && (!range || size === range.bytes) &&
            (length === null || encoded || size === Number(length))) {
          if (complete && hash) onComplete({ digest: hash.digest('hex'), size, identity: openingSourceIdentity(destination) });
          return complete;
        }
        break;
      }
      throw new ImportError('network');
    } finally {
      clearTimeout(timer);
    }
  }

  async function download(track, destination, referer, budget, transfer, options) {
    const urls = new Set([track.baseUrl ?? track.base_url, ...(track.backupUrl ?? track.backup_url ?? [])]);
    const failedCandidates = new Set();
    for (const candidate of urls) {
      if (budget.aborted) throw new ImportError('network');
      const url = cdnUrl(candidate);
      if (!url) continue;
      try {
        return await downloadCandidate(url, destination, referer, budget, transfer, options);
      } catch (error) {
        options.update({ status: 'downloading' });
        await rm(destination, { force: true });
        if (['ENOSPC', 'EACCES', 'EROFS'].includes(error.code)) throw new ImportError('processing');
        if (error.code === 'limit') throw error;
        failedCandidates.add(error.code === 'access' ? 'access' : 'network');
      }
    }
    const allDenied = failedCandidates.size === 1 && failedCandidates.has('access');
    throw new ImportError(allDenied ? 'access' : 'network');
  }

  const rates = supports25Fps ? ['25/1', '30/1', '30000/1001'] : ['30/1', '30000/1001'];
  const importProfile = { width: 852, height: 480, videoCodec: 'h264', nativeVideo, rates, sampleAspects: ['1:1', '640:639'] };

  const input = path => ['-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0', '-i', path];
  const outputLimit = trackLimit * 2;

  async function streams(path, signal) {
    const { stdout } = await run(ffprobe, ['-v', 'error', ...input(path), '-show_streams', '-of', 'json'],
      { env, signal, timeout: 30_000 });
    return JSON.parse(stdout).streams ?? [];
  }

  const pictureFields = ['width', 'height', 'pix_fmt', 'sample_aspect_ratio', 'color_space', 'color_range', 'color_transfer', 'color_primaries'];
  async function progressiveOpening(path, signal) {
    const { stdout, stderr } = await run(ffprobe, ['-v', 'error', '-threads', '1', ...input(path),
      '-read_intervals', '%+#48', '-show_streams', '-show_format', '-show_frames', '-show_entries',
      'frame=stream_index,pts,nb_samples,channels,' + pictureFields.join(',') + ':frame_side_data=', '-of', 'json'],
    { env, signal, timeout: 30_000 });
    const media = JSON.parse(stdout);
    if (stderr) media.frames = [];
    return media;
  }

  // Read compressed packets across the entire selected track. A successful
  // packet walk provides timeline/extent evidence, not a full decode.
  async function packetTracks(path, signal, selector) {
    try {
      const { stdout, stderr } = await run(ffprobe, ['-v', 'error', ...input(path),
        ...(selector == null ? [] : ['-select_streams', String(selector)]),
        '-show_entries', 'packet=stream_index,pts,dts,duration,size,flags', '-of', 'csv=p=0'],
      { env, signal, timeout: 120_000, maxBuffer: 48 * 1024 * 1024 });
      const tracks = new Map();
      if (stderr) return tracks;
      for (const row of stdout.trim().split('\n')) {
        if (!row) continue;
        const [index, ...fields] = row.split(',');
        if (!tracks.has(index)) tracks.set(index, []);
        tracks.get(index).push(fields);
      }
      return tracks;
    } catch (error) {
      signal.throwIfAborted();
      if (error.code === 'ENOENT') throw error;
      return new Map();
    }
  }

  function packetTimeline(track, tracks, { decodedGaps = false } = {}) {
    const picture = track.codec_type === 'video';
    const packets = tracks.get(String(track.index));
    if (!packets || track.start_pts !== 0 || !(track.duration_ts > 0)) return false;
    const pts = [], dts = [];
    let end;
    for (const [p, d, length, size, flags] of packets) {
      const stamp = Number(p), clock = Number(d), ticks = Number(length);
      if (!Number.isSafeInteger(stamp) || !Number.isSafeInteger(clock) || !(Number(size) > 0) ||
          !flags || flags.includes('C')) return false;
      if (!picture) {
        if (clock !== stamp || !Number.isSafeInteger(ticks) || ticks <= 0 ||
            (end === undefined ? stamp > 0 : stamp !== end)) return false;
        end = stamp + ticks;
      }
      pts.push(stamp);
      dts.push(clock);
    }
    if (pts.length < 2 || track.nb_frames && Number(track.nb_frames) !== pts.length) return false;
    const [num, den] = track.time_base.split('/').map(Number);
    if (!picture) {
      if (end === track.duration_ts) return true;
      // FFmpeg 8 can report the millisecond MOV edit end for the stream
      // while retaining the complete final packet. Require exact rounding
      // and full decoded coverage. Never excuse a short packet walk.
      if (!decodedGaps || end < track.duration_ts || !(num > 0 && den > 0)) return false;
      const editMs = Math.round(end * num * 1000 / den);
      return Math.round(editMs * den / (1000 * num)) === track.duration_ts;
    }
    const exact = pictureCoverage(dts, pts, track.duration_ts);
    pts.sort((a, b) => a - b);
    if (!exact) {
      // A reordered regular grid can round the same display interval in two
      // directions (e.g. 533 or 534 ticks). Prove every point on both clocks,
      // including the last sample end; the nominal frame rate is not evidence.
      const period = track.duration_ts / pts.length;
      const onGrid = (stamps, origin, end) => stamps.every((stamp, i) => {
        const width = (stamps[i + 1] ?? end) - stamp;
        return Math.abs(stamp - origin - i * period) <= 1 &&
          width >= Math.floor(period) && width <= Math.ceil(period);
      });
      if (num / den > 0.001 || pts[0] !== 0 || period < 2 || dts[0] >= 0 ||
          !onGrid(pts, 0, track.duration_ts) || !onGrid(dts, dts[0], dts[0] + track.duration_ts)) return false;
    }
    return num > 0 && den > 0 && pts.every((stamp, i) => i < 31 || (stamp - pts[i - 31]) * num >= den);
  }

  async function ordinaryAudio(path, audio, video, signal, packets, opening) {
    if (audio.codec_name !== 'aac' || audio.start_pts !== 0 ||
        Math.abs(Number(audio.duration) - Number(video.duration)) > 0.1) return false;
    try {
      const tracks = packets ?? await packetTracks(path, signal, audio.index);
      if (!packetTimeline(audio, tracks)) return false;
      let frames = opening?.filter(f => f.stream_index === audio.index);
      if (!frames) {
        const { stdout, stderr } = await run(ffprobe, ['-v', 'error', '-threads', '1', ...input(path),
          '-select_streams', 'a:0', '-read_intervals', '%+#8', '-show_frames',
          '-show_entries', 'frame=pts,nb_samples,channels', '-of', 'json'], { env, signal, timeout: 30_000 });
        if (stderr) return false;
        frames = JSON.parse(stdout).frames;
      }
      if (frames?.[0]?.pts !== 0 || !frames.every(f => f.nb_samples > 0 && f.channels === audio.channels)) return false;
      const samplesPerPacket = frames[0].nb_samples;
      const [num, den] = audio.time_base.split('/').map(Number);
      let count = 0;
      return tracks.get(String(audio.index)).every(([pts]) => Number(pts) < 0 ||
        Math.abs(Number(pts) * num / den - count++ * samplesPerPacket / Number(audio.sample_rate)) <= 0.0025);
    } catch (error) {
      signal.throwIfAborted();
      if (error.code === 'ENOENT') throw error;
      return false;
    }
  }

  async function directVideo(video, path, signal, { fast = false, opening, strict = false } = {}) {
    if (video.codec_name !== importProfile.videoCodec || video.pix_fmt !== 'yuv420p' ||
        !(video.width > 0 && video.height > 0) || video.start_pts !== 0 ||
        videoMismatch(video, importProfile)) return false;

    if (nativeVideo) {
      // Inspect pictures in decoder presentation order. A single short interval need
      // not mean the RTC encoder must sustain more than its 30 fps capacity.
      const [num, den] = String(video.time_base).split('/').map(Number);
      const expected = Number(video.nb_frames);
      if (!(num > 0 && den > 0)) return false;
      try {
        const bounded = fast && (opening || packetTimeline(video, await packetTracks(path, signal, video.index)));
        let frames = bounded && opening?.filter(f => f.stream_index === video.index);
        // A valid MP4 can interleave the first tracks unevenly.
        if (frames && frames.length < 2) frames = undefined;
        if (!frames) {
          const { stdout, stderr } = await run(ffprobe, ['-v', 'error', '-threads', '1', ...input(path),
            ...(bounded ? ['-read_intervals', '%+#12'] : []), '-select_streams', 'v:0', '-show_frames', '-show_entries',
            'frame=pts,' + pictureFields.join(',') + ':frame_side_data=', '-of', 'compact=p=0:nk=0'],
          { env, signal, timeout: 300_000, maxBuffer: 48 * 1024 * 1024 });
          if (stderr) throw new ImportError('processing');
          frames = stdout.split('\n').filter(row => row.startsWith('pts=')).map(row =>
            Object.fromEntries(row.split('|').map(field => field.split('='))));
        }
        if (frames.length < 2 || !bounded && Number.isFinite(expected) && frames.length !== expected) return false;
        let previous = -1;
        const window = [];
        let format;
        for (const frame of frames) {
          const pts = Number(frame.pts);
          const properties = pictureFields.map(name => frame[name]).join('|');
          if (!Number.isSafeInteger(pts) || pts <= previous || previous < 0 && pts !== 0 ||
              Number(frame.width) !== video.width || Number(frame.height) !== video.height ||
              frame.pix_fmt !== 'yuv420p' || format && properties !== format) return false;
          if (window.length === 31 && (pts - window.shift()) * num < den) return false;
          window.push(pts);
          previous = pts;
          format = properties;
        }
        if (!(video.duration_ts > previous)) return false;
        // Measure the converted packet sizes because MP4 sample sizes omit parameter sets.
        const annexB = await run(ffmpeg, ['-nostdin', '-v', 'error', ...input(path), '-map', '0:v:0',
          '-frames:v', '6', '-c:v', 'copy', '-bsf:v', 'h264_mp4toannexb', '-f', 'framecrc', '-'],
        { env, signal, timeout: 30_000 });
        const sizes = annexB.stdout.split('\n').filter(row => row.startsWith('0,')).map(row => Number(row.split(',')[4]));
        if (annexB.stderr) throw new ImportError('processing');
        return sizes.length >= 2 && sizes.every(size => size > 0 && size <= openingVideoLimit);
      } catch (error) {
        signal.throwIfAborted();
        if (strict || error.code === 'ENOENT') throw error;
        return false;
      }
    }

    if (!importProfile.rates.includes(video.r_frame_rate)) return false;
    // MP4 can store a millisecond-rounded grid in a much finer track time base.
    // Check display order (H.264 B frames can arrive out of order) and the final frame end.
    const [rateNumerator, rateDenominator] = video.r_frame_rate.split('/').map(Number);
    const [timeNumerator, timeDenominator] = String(video.time_base).split('/').map(Number);
    const onGrid = (pts, frame) => Number.isSafeInteger(pts) &&
      Math.abs(pts * timeNumerator * rateNumerator - frame * rateDenominator * timeDenominator) * 1000 <=
        timeDenominator * rateNumerator;
    try {
      const { stdout, stderr } = await run(ffprobe, ['-v', 'error', ...input(path), '-select_streams', 'v:0',
        '-show_entries', 'packet=pts', '-of', 'csv=p=0'], { env, signal, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
      const packets = stdout.trim().split('\n').map(value => /^-?\d+$/.test(value) ? Number(value) : NaN);
      packets.sort((a, b) => a - b);
      return !stderr && onGrid(video.duration_ts, packets.length) && packets.every(onGrid);
    } catch (error) {
      signal.throwIfAborted();
      if (strict || error.code === 'ENOENT') throw error;
      return false;
    }
  }

  async function completeProgressiveTail(movie, video, audio, signal) {
    if (!await directVideo(video, movie, signal)) return false;
    const probe = await run(ffprobe, ['-v', 'error', ...input(movie), '-show_packets', '-show_entries',
      'packet=stream_index,pts,dts', '-of', 'csv=p=1'], { env, signal, timeout: 120_000, maxBuffer: 48 * 1024 * 1024 });
    if (probe.stderr) return false;
    const decode = [], presentation = [];
    let audioPackets = 0;
    for (const line of probe.stdout.trim().split('\n')) {
      if (!line.startsWith('packet,')) continue;
      const [index, pts, dts] = line.slice(7).split(',').map(Number);
      if (index === audio.index && Number.isSafeInteger(pts) && Number.isSafeInteger(dts)) audioPackets++;
      if (index !== video.index) continue;
      if (!Number.isSafeInteger(pts) || !Number.isSafeInteger(dts)) return false;
      decode.push(dts);
      presentation.push(pts);
    }
    if (!decode.length || decode.length !== Number(video.nb_frames) || audioPackets !== Number(audio.nb_frames)) return false;
    if (!pictureCoverage(decode, presentation, video.duration_ts)) return false;
    const pcm = await run(ffprobe, ['-v', 'error', '-threads', '1', ...input(movie), '-select_streams', 'a:0',
      '-show_frames', '-show_entries', 'frame=pts,nb_samples', '-of', 'csv=p=0'],
    { env, signal, timeout: 300_000, maxBuffer: 32 * 1024 * 1024 });
    const [num, den] = String(audio.time_base).split('/').map(Number);
    const rate = Number(audio.sample_rate);
    if (pcm.stderr || !(num > 0 && den > 0 && rate > 0)) return false;
    // The publisher permits a quarter of a 10 ms PCM block of source-clock
    // drift, independent of elapsed time (rawAudioTolerance).
    const tolerance = rate * 0.0025;
    let samples = 0, lastBlock = 0;
    for (const row of pcm.stdout.trim().split('\n')) {
      const [pts, count] = row.split(',').map(Number);
      if (!Number.isSafeInteger(pts) || !Number.isSafeInteger(count) || count <= 0 ||
          Math.abs(pts * num / den * rate - samples) > tolerance) return false;
      samples += count;
      lastBlock = count;
    }
    // The last AAC access unit may contain encoder padding beyond its edit.
    const end = Number(audio.duration_ts) * num / den * rate;
    if (!Number.isFinite(end) || end > samples + tolerance || end <= samples - lastBlock - tolerance) return false;
    const decoded = await run(ffmpeg, ['-nostdin', '-v', 'error', '-xerror', '-threads', '1', ...input(movie),
      '-map', '0:v:0', '-map', '0:a:0', '-fps_mode', 'passthrough', '-enc_time_base:v', video.time_base, '-f', 'null', '-'], { env, signal, timeout: 300_000 });
    return !decoded.stderr;
  }

  async function prepare({ copyVideo, preserveGeometry = false, correctColor = false, correctAudio = false, video, audio, videoFile, audioFile = videoFile, output, duration, signal, update }) {
    // DAR includes non-square samples and FFmpeg's automatic display rotation.
    // Fit the entire image inside a square-pixel canvas, rounding chroma to even sizes.
    const fit = "scale=w='max(2,trunc(min(852,480*dar)/2)*2)':h='max(2,trunc(min(480,852/dar)/2)*2)'";
    const convertColor = correctColor || needsColorConversion(video);
    let color = ['colorspace=all=bt709', ...(!knownProperty(video.color_space) ? ['ispace=bt709'] : []),
      ...(!knownProperty(video.color_transfer) ? ['itrc=bt709'] : []),
      ...(!knownProperty(video.color_primaries) ? ['iprimaries=bt709'] : [])].join(':');
    if (correctColor) {
      // The newer scaler converts each frame using its own color properties.
      // FFmpeg 5.1 zscale can pass through later frames after an already-BT.709
      // opening. A different output depth forces it to inspect every frame.
      const help = await run(ffmpeg, ['-hide_banner', '-h', 'filter=scale'], { env, signal, timeout: 30_000 });
      color = help.stdout.includes('out_primaries')
        ? 'scale=out_color_matrix=bt709:out_primaries=bt709:out_transfer=bt709'
        : 'zscale=matrix=709:primaries=709:transfer=709:range=limited,format=yuv420p16le,format=yuv420p';
    }
    const nativeFit = `scale=${video.width}:${video.height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${video.width}:${video.height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
    const encode = preserveGeometry ? ['-vf', (convertColor ? color + ',' : '') + nativeFit, '-fps_mode', 'passthrough', '-enc_time_base:v', video.time_base,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads:v', '2', '-preset', 'veryfast', '-crf', '18', '-bf', '0',
      ...(convertColor ? ['-x264-params', 'colorprim=bt709:transfer=bt709:colormatrix=bt709'] : [])] : ['-vf', (convertColor ? color + ',' : '') + fit + ',setsar=1,pad=852:480:(ow-iw)/2:(oh-ih)/2,fps=30:start_time=0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads:v', '2', '-preset', 'veryfast', '-crf', '23', '-bf', '0',
      ...(convertColor ? ['-x264-params', 'colorprim=bt709:transfer=bt709:colormatrix=bt709'] : [])];
    const audioArgs = !correctAudio && audio.codec_name === 'aac' && audio.start_pts === 0 ? ['-c:a', 'copy'] :
      ['-af', 'aresample=48000:async=1:first_pts=0', '-c:a', 'aac'];
    const encoding = spawn(ffmpeg, ['-nostdin', '-v', 'error', '-xerror', '-copyts',
      ...(update ? ['-progress', 'pipe:1', '-nostats'] : []), '-filter_threads', '1',
      ...input(videoFile), ...(audioFile === videoFile ? [] : input(audioFile)),
      '-map', '0:v:0', '-map', audioFile === videoFile ? '0:a:0' : '1:a:0',
      ...(copyVideo ? ['-c:v', 'copy'] : encode), ...audioArgs, '-movflags', '+faststart',
      '-fs', String(outputLimit), output], { env, signal, killSignal: 'SIGKILL', stdio: ['ignore', update ? 'pipe' : 'ignore', 'ignore'] });
    if (update) {
      const ends = [video, audio].map(track => Number(track.start_time) + Number(track.duration));
      const seconds = Math.max(...ends);
      const reliable = duration > 0 && ends.every(end => end > 0 && Math.abs(end - duration) <= 1) &&
        Math.abs(ends[0] - ends[1]) <= 1;
      let last;
      createInterface({ input: encoding.stdout }).on('line', line => {
        if (!line.startsWith('out_time_us=')) return;
        const micros = Number(line.slice(12));
        const measured = reliable && Number.isSafeInteger(micros) && micros > 0 && micros <= seconds * 1e6
          ? Math.min(99, Math.floor(micros / (seconds * 1e4))) : undefined;
        const percent = measured > 0 ? measured : undefined;
        if (percent !== last) update({ status: 'preparing', processingPercent: percent });
        last = percent;
      });
    }
    await new Promise((resolve, reject) => {
      encoding.on('error', reject);
      encoding.on('close', code => code === 0 ? resolve() : reject(new ImportError('processing')));
    });
    if ((await stat(output)).size >= outputLimit) throw new ImportError('limit');
    return await probePreparedSource(output, duration, signal, { ffprobe, env });
  }

  async function decodedFrames(path, selector, fields, signal) {
    const { stdout, stderr } = await run(ffprobe, ['-v', 'error', '-threads', '1', ...input(path),
      '-select_streams', selector, '-show_frames', '-show_entries', 'frame=' + fields + ':frame_side_data=',
      '-of', 'compact=p=0:nk=0'], { env, signal, timeout: 300_000, maxBuffer: 48 * 1024 * 1024 });
    if (stderr) {
      // Only affirmative bitstream damage is a permanent refusal. I/O,
      // resource exhaustion and process failures can be retried manually.
      if (/Invalid NAL unit|corrupt decoded frame|error while decoding|partial file|Invalid data found/i.test(stderr)) {
        throw new ImportError('format');
      }
      throw new ImportError('processing');
    }
    return stdout.split('\n').filter(row => row.includes('pts_time=')).map(row =>
      Object.fromEntries(row.split('|').filter(field => field.includes('=')).map(field => field.split('='))));
  }

  // Keep the counting clock between discontinuities. Only a discrete
  // forward step between adjacent AAC frames can start a new span. A
  // missing 1024-sample unit and accumulated drift remain out of bounds.
  function audioClock(frames, sound, atStop = () => true) {
    const rate = Number(sound.sample_rate);
    const [num, den] = String(sound.time_base).split('/').map(Number);
    const canSkip = supportsAudioGaps && sound.codec_name === 'aac' && sound.start_pts === 0 &&
      [44100, 48000].includes(rate);
    let expected = 0, previousEnd, hasGaps = false, count = 0;
    for (const frame of frames) {
      const at = Math.round(Number(frame.pts) * num * rate / den);
      count = Number(frame.nb_samples);
      if (!Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(count) || count <= 0) return;
      const jump = at - previousEnd;
      if (canSkip && jump >= rate * 0.03 && jump <= rate * 0.1) {
        hasGaps = true;
        expected = at;
      }
      if (Math.abs(at - expected) > rate * 0.0025 && (atStop(expected / rate) || atStop(at / rate))) return;
      expected += count;
      previousEnd = at + count;
    }
    return { end: expected / rate, hasGaps, lastDuration: count / rate };
  }

  async function validateAudioClock(path, sound, signal, packets) {
    const frames = await decodedFrames(path, 'a:0', 'pts,pts_time,nb_samples', signal);
    const clock = audioClock(frames, sound);
    if (!clock || !frames.length || Math.abs(clock.end - Number(sound.duration)) > 0.05) throw new ImportError('format');
    if (!clock.hasGaps) return clock;
    // A decodable short interval cannot excuse a damaged packet or
    // incomplete final extent. The final AAC unit can include encoder padding.
    const tracks = packets ?? await packetTracks(path, signal, sound.index);
    const tail = clock.end - Number(sound.duration);
    // Some decoders trim the last unit to the MOV end time.
    if (frames.some((frame, index) => index === frames.length - 1
      ? Number(frame.nb_samples) > 1024 : Number(frame.nb_samples) !== 1024) ||
        !packetTimeline(sound, tracks, { decodedGaps: true }) || tail < -0.0025 || tail > clock.lastDuration + 0.0025 ||
        tracks.get(String(sound.index)).filter(([pts]) => Number(pts) >= 0).length !== frames.length) {
      throw new ImportError('format');
    }
    return clock;
  }

  async function diagnoseInterruption(path, signal, position) {
    const tracks = await streams(path, signal);
    const video = tracks.find(track => track.codec_type === 'video');
    const audio = tracks.find(track => track.codec_type === 'audio');
    if (tracks.length !== 2 || !video || !audio) return 'irreparable';
    // The terminal cursor is the last submitted source time. Decoder read-ahead
    // may observe the next picture or PCM block just before it would play.
    const atStop = time => time >= position - 0.1 && time <= position + 0.5;
    try {
      const pictures = await decodedFrames(path, 'v:0', 'pts_time,' + pictureFields.join(','), signal);
      if (!pictures.length || video.nb_frames && pictures.length !== Number(video.nb_frames)) return 'irreparable';
      const first = pictures[0];
      if (pictures.some(frame => atStop(Number(frame.pts_time)) && needsColorConversion(frame))) return 'color';
      if (pictures.some(frame => atStop(Number(frame.pts_time)) && (frame.width !== first.width ||
          frame.height !== first.height || frame.pix_fmt !== first.pix_fmt || frame.sample_aspect_ratio !== first.sample_aspect_ratio))) {
        return nativeGeometry(video.width, video.height) ? 'picture' : '480p';
      }
      const sound = await decodedFrames(path, 'a:0', 'pts,pts_time,nb_samples', signal);
      if (!sound.length) return 'irreparable';
      if (!audioClock(sound, audio, atStop)) return 'audio';
      return 'original';
    } catch (error) {
      if (error.code === 'format') return 'irreparable';
      throw error;
    }
  }

  async function repairPlayback(path, output, duration, signal, update, plan) {
    const tracks = await streams(path, signal);
    const video = tracks.find(track => track.codec_type === 'video');
    const audio = tracks.find(track => track.codec_type === 'audio');
    if (!video || !audio || !['audio', 'picture', 'color', '480p', 'color-480p'].includes(plan)) throw new ImportError('format');
    const seconds = await prepare({ copyVideo: plan === 'audio', correctAudio: plan === 'audio',
      preserveGeometry: plan === 'picture' || plan === 'color',
      correctColor: plan === 'color' || plan === 'color-480p' || plan === '480p' && needsColorConversion(video),
      video, audio, videoFile: path, output, duration, signal, update });
    const corrected = await streams(output, signal);
    const picture = corrected.find(track => track.codec_type === 'video');
    const sound = corrected.find(track => track.codec_type === 'audio');
    if (corrected.length !== 2 || !picture || !sound || sound.start_pts !== 0 ||
        Math.abs(Number(sound.duration) - Number(audio.duration)) > 0.1 ||
        Math.abs(Number(picture.duration) - Number(video.duration)) > 0.1 ||
        Math.abs(seconds - duration) > 0.1) throw new ImportError('format');
    if (!await directVideo(picture, output, signal, { strict: true })) {
      if ((plan === 'picture' || plan === 'color') && Math.min(video.width, video.height) > 480) {
        throw Object.assign(new Error('Native quality candidate exceeds the publisher profile'), { code: 'needs-480p' });
      }
      throw new ImportError('format');
    }
    await validateAudioClock(output, sound, signal);
    return seconds;
  }

  async function repairTracks(path, signal) {
    const input = await streams(path, signal);
    const video = input.find(track => track.codec_type === 'video');
    const audio = input.find(track => track.codec_type === 'audio');
    if (input.length === 2 && delayedAacStart(video, audio) && await directVideo(video, path, signal)) return { video, audio };
  }

  async function canRepairTiming(path, signal) {
    return Boolean(await repairTracks(path, signal));
  }

  async function repairTiming(path, output, duration, signal, update, isCurrent = () => true) {
    const tracks = await repairTracks(path, signal);
    if (!tracks) throw new ImportError('format');
    signal.throwIfAborted();
    if (!isCurrent()) throw new ImportError('repair-unavailable');
    const seconds = await prepare({ copyVideo: true, ...tracks, videoFile: path, output, duration, signal, update });
    const corrected = await streams(output, signal);
    const picture = corrected.find(track => track.codec_type === 'video');
    const sound = corrected.find(track => track.codec_type === 'audio');
    // Audio padding may differ by one AAC frame at each end after resampling.
    const expectedEnd = Number(tracks.audio.start_time) + Number(tracks.audio.duration);
    if (corrected.length !== 2 || corrected.some(track => track.start_pts !== 0) ||
        picture?.nb_frames !== tracks.video.nb_frames || !(Math.abs(Number(picture?.duration) - Number(tracks.video.duration)) <= 0.001) ||
        !(Math.abs(Number(sound?.duration) - expectedEnd) <= 2 * 1024 / 48000) || Math.abs(seconds - duration) > 1) throw new ImportError('format');
    return seconds;
  }

  async function prepareCached(path, output, duration, signal, source, { verifiedAudioTail = false, update } = {}) {
    try {
      if (verifiedAudioTail && !supportsAudioTail) throw new ImportError('missing-tracks');
      const tracks = await streams(path, signal);
      const video = tracks.find(stream => stream.codec_type === 'video');
      const audio = tracks.find(stream => stream.codec_type === 'audio');
      if (!video || !audio) throw new ImportError('missing-tracks');
      const copyVideo = await directVideo(video, path, signal);
      if (copyVideo && audio.codec_name === 'aac' && audio.start_pts === 0) {
        if (!supportsAudioGaps) await validateAudioClock(path, audio, signal);
        return { reuse: true };
      }
      return { duration: await prepare({ copyVideo, video, audio, videoFile: path, output, duration, signal, update }) };
    } catch (error) {
      signal.throwIfAborted();
      if (['ENOSPC', 'EACCES', 'EROFS', 'ENOENT'].includes(error.code)) throw error;
      await rm(output, { force: true });
      // Old Rooms may be attached to a complete rendition that this decoder cannot read.
      const result = {};
      update?.({ status: 'downloading' });
      result.duration = await importVideo({ source, output, workDir: dirname(output), signal, update: update ?? (() => {}),
        onVerifiedAudioTail() { result.verifiedAudioTail = true; } });
      return result;
    }
  }

  async function importVideo({ source, workDir, output, update, signal, onVerifiedAudioTail, onVerifiedOutput, cachedSD = false, onSDOnly, now = Date.now }) {
    const referer = videoUrl(source);
    const info = await api('/x/web-interface/view', { bvid: source.bvid }, referer, signal);
    const page = info.pages?.find(item => item.page === source.part);
    if (info.bvid && info.bvid !== source.bvid || !page?.cid) throw new ImportError('part');
    const duration = Number(page.duration);
    update({ title: info.title, partTitle: info.pages.length > 1 ? page.part : null,
      coverUrl: coverUrl(page.first_frame) ?? coverUrl(info.pic) });
    if (info.rights?.pay || info.rights?.arc_pay || info.rights?.is_stein_gate) {
      throw new ImportError(info.rights.is_stein_gate ? 'format' : 'access');
    }
    const playurl = fnval => api('/x/player/playurl', {
      bvid: source.bvid, cid: page.cid, qn: nativeVideo ? 64 : 32, fnver: 0, fnval, fourk: 0,
    }, referer, signal);
    const wrongPart = data => data.cid != null && String(data.cid) !== String(page.cid) ||
      data.bvid && data.bvid !== source.bvid;
    const videoFile = join(workDir, 'video.m4s');
    const audioFile = join(workDir, 'audio.m4s');
    const transfer = nativeVideo ? { remaining: trackLimit * 2 } : undefined;
    const downloadBudget = AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]);
    async function fetchTrack(track, path, options) {
      update({ status: 'downloading' });
      const complete = await download(track, path, referer, downloadBudget, transfer,
        { ...options, update });
      update({ status: 'preparing' });
      return complete;
    }
    // A complete movie remains mandatory for import. A checked HTTP prefix
    // can rule out an SD track when its decoded picture and MOV duration agree.
    async function sdPicture(path, track) {
      try {
        const { stdout, stderr } = await run(ffprobe, ['-v', 'error', '-threads', '1', ...input(path),
          '-select_streams', 'v:0', '-read_intervals', '%+#8', '-show_frames', '-show_entries',
          'stream=width,height,duration:frame=width,height', '-of', 'json'], { env, signal, timeout: 30_000 });
        const { frames, streams } = JSON.parse(stdout);
        const video = streams?.[0];
        return !stderr && pageMatches(Number(video?.duration)) && video.width === track.width && video.height === track.height &&
          frames?.length > 0 && frames.every(frame => frame.width === video.width && frame.height === video.height);
      } catch {
        signal.throwIfAborted();
        return false;
      }
    }
    async function* candidates(tracks, path, type) {
      for (const track of tracks) {
        signal.throwIfAborted();
        if (downloadBudget.aborted) throw new ImportError('network');
        try {
          const inspectSD = type === 'video' && sdOffer(track) &&
            (cachedSD || single?.copy && area(single.video) >= area(track));
          const completeFile = await fetchTrack(track, path, { kind: type, prefixBytes: inspectSD ? 256 * 1024 : undefined });
          if (!completeFile) {
            if (await sdPicture(path, track)) {
              observedSD(track);
              continue;
            }
            await fetchTrack(track, path, { kind: type });
          }
          const stream = (await streams(path, signal)).find(stream => stream.codec_type === type);
          if (!(Number(stream?.duration) > 0) || (nativeVideo ? !pageMatches(Number(stream.duration)) : Number(stream.duration) < duration - 2)) throw new ImportError('missing-tracks');
          yield { stream, track };
        } catch (error) {
          signal.throwIfAborted();
          record(error);
        }
      }
    }

    let failure;
    function record(error) {
      signal.throwIfAborted();
      if (['ENOSPC', 'EACCES', 'EROFS', 'ENOENT'].includes(error.code)) throw new ImportError('processing');
      const next = error instanceof ImportError ? error : new ImportError('processing');
      if (!failure || !failure.retryable && next.retryable) failure = next;
    }
    let downloadedMovie, single, pendingTail, progressiveSDOnly = false;
    const movie = join(workDir, 'progressive.mp4.download');
    // The page reports whole seconds; playurl timelength measures the selected part in milliseconds.
    const pageMatches = seconds => Number.isFinite(seconds) && seconds > 0 &&
      seconds >= duration - Math.min(1, duration * 0.1) && seconds <= duration + 1;
    const complete = (stream, seconds) => Number(stream?.duration) > 0 &&
      Math.abs(Number(stream.duration) - seconds) <= Math.min(2, Math.max(0.1, seconds * 0.02));
    async function prepareSingle() {
      update({ status: 'preparing' });
      if (single.copy && single.fastPath && downloadedMovie?.identity &&
          openingSourceIdentity(movie) === downloadedMovie.identity) {
        const seconds = preparedDuration(single.media, duration);
        if (openingSourceIdentity(movie) !== downloadedMovie.identity) throw new ImportError('processing');
        renameSync(movie, output);
        onVerifiedOutput?.({ ...downloadedMovie, identity: openingSourceIdentity(output),
          quality: { width: single.video.width, height: single.video.height } });
        return seconds;
      }
      if (single.verifiedAudioTail) {
        // The verified file is already the desired two-track MP4. Remuxing
        // with FFmpeg 5.1 can replace the true last sample duration by its mean.
        await probePreparedSource(movie, duration, signal, { ffprobe, env });
        await rename(movie, output);
        onVerifiedAudioTail?.();
        // The movie header can round up to whole milliseconds.
        return Number(single.audio.duration);
      }
      return prepare({ copyVideo: single.copy, video: single.video, audio: single.audio, videoFile: movie, output, duration, signal, update });
    }
    if (nativeVideo && duration > 0) {
      try {
        const data = await playurl(1);
        if (wrongPart(data)) throw new ImportError('part');
        const seconds = Number(data.timelength) / 1000;
        if (data.is_preview || data.durl?.length && !pageMatches(seconds)) {
          throw new ImportError('access');
        }
        const part = data.durl?.length === 1 && data.durl[0];
        if (part && (!part.order || part.order === 1) && Number(data.timelength) > 0) {
          await fetchTrack({ baseUrl: part.url, backupUrl: part.backup_url }, movie, {
            kind: 'movie', onComplete(proof) { downloadedMovie = proof; },
          });
          if (part.size > 0 && Number(part.size) !== (await stat(movie)).size) throw new ImportError('network');
          const media = await progressiveOpening(movie, signal);
          const tracks = media.streams ?? [];
          const video = tracks.filter(stream => stream.codec_type === 'video');
          const audio = tracks.filter(stream => stream.codec_type === 'audio');
          if (video.length !== 1 || audio.length !== 1 || !complete(audio[0], seconds)) {
            throw new ImportError('missing-tracks');
          }
          if (!['h264', 'hevc', 'av1'].includes(video[0].codec_name) || !['aac', 'opus'].includes(audio[0].codec_name)) {
            throw new ImportError('codec');
          }
          if (!complete(video[0], seconds) || Math.abs(Number(video[0].duration) - Number(audio[0].duration)) > 0.1 &&
              video[0].start_pts === 0 && audio[0].start_pts === 0) {
            const picture = Number(video[0].duration), sound = Number(audio[0].duration);
            if (supportsAudioTail && tracks.length === 2 && Number(part.size) > 0 && video[0].codec_name === 'h264' && audio[0].codec_name === 'aac' &&
                video[0].start_pts === 0 && audio[0].start_pts === 0 && picture >= duration - 2 &&
                picture < sound && sound - picture <= 2 && pageMatches(sound)) {
              pendingTail = { video: video[0], audio: audio[0] };
            }
            throw new ImportError('missing-tracks');
          }
          update({ status: 'preparing' });
          const shortEdge = Math.min(video[0].width, video[0].height);
          const packets = tracks.length === 2 ? await packetTracks(movie, signal) : new Map();
          const pictureChecked = packetTimeline(video[0], packets);
          let fastPath = pictureChecked && await ordinaryAudio(movie, audio[0], video[0], signal, packets, media.frames);
          if (!fastPath && audio[0].codec_name === 'aac' && audio[0].start_pts === 0) {
            const clock = await validateAudioClock(movie, audio[0], signal, packets);
            fastPath = clock.hasGaps && pictureChecked;
          }
          const copy = (!cachedSD || shortEdge >= 720) && await directVideo(video[0], movie, signal, { fast: fastPath, opening: media.frames });
          single = { video: video[0], audio: audio[0], copy, fastPath, media };
          progressiveSDOnly = shortEdge > 0 && shortEdge <= 480 &&
            Number.isInteger(data.quality) && data.quality > 0 && data.quality <= 32 &&
            (copy || await sdPicture(movie, video[0]));
          if (single.copy && Math.min(single.video.width, single.video.height) >= 720) return await prepareSingle();
        }
      } catch (error) {
        record(error);
        single = undefined;
        await rm(output, { force: true });
      }
    }
    let playback;
    try {
      playback = await playurl(16);
      if (wrongPart(playback)) throw new ImportError('part');
      if (playback.is_preview || playback.dash?.duration < duration - 2 ||
          playback.timelength / 1000 < duration - 2) throw new ImportError('access');
    } catch (error) {
      signal.throwIfAborted();
      if (single) return cachedSD ? null : prepareSingle();
      throw error;
    }
    // The progressive listing supplies the checked byte length and the DASH
    // listing independently measures this part's complete duration. No DASH
    // track needs to be fetched to establish the progressive file's coverage.
    if (pendingTail && pageMatches(Number(playback.dash?.duration)) &&
        Math.round(Number(pendingTail.audio.duration) * 1000) === Number(playback.timelength)) {
      try {
        if (await completeProgressiveTail(movie, pendingTail.video, pendingTail.audio, signal)) {
          single = { ...pendingTail, copy: true, verifiedAudioTail: true };
        }
      } catch (error) { record(error); }
    }
    const hd = track => Math.min(track.width, track.height) >= 720;
    const area = track => track.width * track.height;
    function nativeRank(track) {
      if (!nativeVideo || !nativeGeometry(track.width, track.height) || !track.codecs?.startsWith('avc1.')) return 0;
      // Prefer the HD tier, including a square 720p movie alongside wide SD.
      return (hd(track) ? 1280 * 720 : 0) + area(track);
    }
    const videos = (playback.dash?.video ?? []).filter(track => /^(avc1|hev1|hvc1|av01)\./.test(track.codecs))
      .sort((a, b) => nativeRank(b) - nativeRank(a) || videoPriority(a, rates) - videoPriority(b, rates) ||
        (videoPriority(a, rates) === 3 ? a.id - b.id : b.id - a.id));
    const audios = (playback.dash?.audio ?? []).filter(track => /^(mp4a\.|opus$)/i.test(track.codecs))
      .sort((a, b) => Number(b.codecs === 'mp4a.40.2') - Number(a.codecs === 'mp4a.40.2') || b.bandwidth - a.bandwidth);
    if (!playback.dash?.video?.length || !playback.dash?.audio?.length || !(duration > 0)) {
      if (single) return cachedSD ? null : prepareSingle();
      if (cachedSD && !failure) return null;
      throw failure ?? new ImportError('missing-tracks');
    }
    if (!videos.length || !audios.length) {
      const present = track => typeof track.codecs === 'string' && track.codecs.length > 0;
      const confirmed = (!videos.length && playback.dash.video.every(present)) ||
        (!audios.length && playback.dash.audio.every(present));
      if (single) return cachedSD ? null : prepareSingle();
      if (cachedSD && !failure) return null;
      throw failure ?? new ImportError(confirmed ? 'codec' : 'missing-tracks');
    }

    // The progressive file established its dimensions and tracks. The separate
    // response must describe a complete SD-only offer for the selected part.
    // Missing or contradictory renditions leave the next Room free to retry.
    const sdOffer = track => Number.isInteger(track.id) && track.id > 0 && track.id <= 32 &&
      Number.isInteger(track.width) && track.width > 0 && Number.isInteger(track.height) && track.height > 0 &&
      Math.min(track.width, track.height) <= 480 && cdnUrl(track.baseUrl ?? track.base_url);
    const sdTracks = single && progressiveSDOnly && pageMatches(playback.dash.duration ?? playback.timelength / 1000) &&
      playback.dash.video.every(sdOffer) && audios.some(track => cdnUrl(track.baseUrl ?? track.base_url))
      ? new Set(playback.dash.video) : undefined;
    let checkedAt;
    function observedSD(track) {
      if (sdTracks?.delete(track) && sdTracks.size === 0) checkedAt = now();
    }
    function result(duration) {
      if (checkedAt !== undefined && !failure) onSDOnly?.(checkedAt);
      return duration;
    }

    // Probe plausible direct renditions first. Defer a conversion only while a
    // different rendition could still supply compatible original pictures.
    const directCandidates = nativeVideo ? videos.filter(track => track.codecs.startsWith('avc1.') &&
      (!track.width || !track.height || nativeGeometry(track.width, track.height))) : videos;
    const convert = [];
    let bestSD;
    const sdFile = join(workDir, 'fallback-video.m4s');
    async function prepareDash(copyVideo, video, path) {
      for await (const { stream: audio } of candidates(audios, audioFile, 'audio')) {
        update({ status: 'preparing' });
        try {
          let copy = copyVideo;
          if (nativeVideo && audio.start_pts === 0 && video.start_pts === 0 &&
              Math.abs(Number(audio.duration) - Number(video.duration)) > 0.1) throw new ImportError('missing-tracks');
          if (nativeVideo && !await ordinaryAudio(audioFile, audio, video, signal)) {
            if (audio.codec_name === 'aac' && audio.start_pts === 0) await validateAudioClock(audioFile, audio, signal);
            if (copy) copy = await directVideo(video, path, signal);
          }
          return await prepare({ copyVideo: copy, video, audio, videoFile: path, audioFile, output, duration, signal, update });
        } catch (error) {
          record(error);
          await rm(output, { force: true });
        }
      }
    }
    async function tryDash(tracks, fallback) {
      for await (const { stream: video, track } of candidates(tracks, videoFile, 'video')) {
        const shortEdge = Math.min(video.width, video.height);
        if (shortEdge > 0 && shortEdge <= 480 && sdTracks?.has(track) && await sdPicture(videoFile, track)) observedSD(track);
        if (cachedSD && !hd(video)) continue;
        const copyVideo = !fallback && await directVideo(video, videoFile, signal, { fast: true });
        if (cachedSD && !copyVideo) continue;
        if (nativeVideo && copyVideo && !hd(video)) {
          // A later listing may understate its true dimensions. Keep the best
          // direct SD video on disk until all potential HD tracks are checked.
          if ((!single?.copy || area(video) > area(single.video)) && (!bestSD || area(video) > area(bestSD))) {
            await rename(videoFile, sdFile);
            bestSD = video;
          }
          continue;
        }
        if (nativeVideo && !copyVideo && !fallback && (track !== tracks.at(-1) || single?.copy || bestSD)) {
          convert.push(track);
          continue;
        }
        const prepared = await prepareDash(copyVideo, video, videoFile);
        if (prepared) return prepared;
      }
    }
    // With a retained fallback, inspect the offered files even when the listing
    // understates their dimensions. Only an actual compatible HD track replaces it.
    const direct = await tryDash(cachedSD || sdTracks && single.copy ? videos : directCandidates, false);
    if (direct) return result(direct);
    if (cachedSD) return result(null);
    if (bestSD) {
      const prepared = await prepareDash(true, bestSD, sdFile);
      if (prepared) return result(prepared);
    }
    if (single?.copy) return result(await prepareSingle());
    convert.push(...videos.filter(track => !directCandidates.includes(track)));
    if (convert.length) {
      const converted = await tryDash(convert, true);
      if (converted) return result(converted);
    }
    if (single) return result(await prepareSingle());
    throw failure ?? new ImportError('missing-tracks');
  }
  async function inspectDimensions(path, signal) {
    const video = (await streams(path, signal)).find(stream => stream.codec_type === 'video');
    if (!(video?.width > 0 && video.height > 0)) throw new ImportError('format');
    return { width: video.width, height: video.height };
  }
  async function inspectShortEdge(path, signal) {
    const { width, height } = await inspectDimensions(path, signal);
    return Math.min(width, height);
  }
  return Object.assign(importVideo, { prepareCached, diagnoseInterruption, repairPlayback, canRepairTiming, repairTiming, inspectDimensions, supportsAudioTail, supportsAudioGaps, supports25Fps, nativeVideo,
    largeOpening: nativeVideo && openingVideoLimit > legacyOpeningVideoBytes,
    inspectShortEdge: nativeVideo ? inspectShortEdge : undefined });
}
