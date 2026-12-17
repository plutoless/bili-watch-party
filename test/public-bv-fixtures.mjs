import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createImporter } from '../src/importer.js';

export const mediaCases = [
  ['native', '852x480', '30000/1001'], ['film', '852x480', '24'], ['broadcast', '852x480', '25'],
  ['native-rounded', '852x480', '30'], ['native-film-primaries', '852x480', '30'],
  ['native-30', '852x480', '30'], ['high-rate', '852x480', '60'], ['standard', '640x480', '30000/1001'],
  ['portrait', '480x852', '30000/1001'], ['hd', '1280x720', '30000/1001'],
  ['film-wide', '1920x800', '24000/1001'], ['square', '480x480', '50'],
  ['p3', '852x480', '30'], ['hevc', '640x360', '25'], ['full-hd', '1920x1080', '60000/1001'], ['rotated', '640x360', '25'], ['variable', '852x480', '30'],
];

// Add a valid H.264 filler-data NAL to a synthetic opening picture. Measuring
// after MP4-to-Annex-B conversion includes the codec parameter sets.
export function largeOpeningMovie(directory) {
  const movie = join(directory, 'large-opening.mp4');
  const raw = join(directory, 'picture.h264');
  const ffmpeg = args => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24', '-t', '1',
    '-c:v', 'libx264', '-bf', '0', '-threads:v', '1', '-pix_fmt', 'yuv420p', raw]);
  const original = readFileSync(raw);
  const first = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'packet=size', '-of', 'csv=p=0',
    '-read_intervals', '%+#1', raw]).toString().trim());
  const mux = () => ffmpeg(['-r', '24', '-i', raw, '-f', 'lavfi', '-i', 'sine=sample_rate=48000',
    '-t', '1', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', movie]);
  const openingBytes = () => Number(ffmpeg(['-i', movie, '-map', '0:v:0', '-frames:v', '1', '-c:v', 'copy',
    '-bsf:v', 'h264_mp4toannexb', '-f', 'framecrc', '-']).toString().split('\n').find(row => row.startsWith('0,')).split(',')[4]);
  mux();
  const filler = Buffer.alloc(200314 - openingBytes(), 0xff);
  filler.set([0, 0, 1, 12]);
  filler[filler.length - 1] = 0x80;
  writeFileSync(raw, Buffer.concat([original.subarray(0, first), filler, original.subarray(first)]));
  mux();
  assert.equal(openingBytes(), 200314, 'first Annex B access unit');
  return movie;
}

export function publicTracks(directory, [name, size, rate], duration = name === 'native-rounded' ? 1.034 : 1, supports25Fps = true, nativeVideo = false, options = {}) {
  const file = part => join(directory, part);
  const ffmpeg = args => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args]);
  const corners = ['red', 'lime', 'blue', 'yellow'].map((color, index) =>
    `drawbox=x=${index % 2 ? 'iw*0.8' : '0'}:y=${index >= 2 ? 'ih*0.8' : '0'}:w=iw*0.2:h=ih*0.2:c=${color}:t=fill`);
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=' + size + ':rate=' + rate, '-t', String(duration),
    '-vf', [...(name === 'oversized-opening' ? ['noise=alls=100:allf=t'] : []), ...corners, ...(name === 'variable' ? ["select='not(eq(mod(n,5),2))'"] : [])].join(','),
    ...(name === 'oversized-opening' ? ['-crf', '8'] : []),
    ...(name === 'fragmented' ? ['-movflags', '+frag_keyframe+empty_moov'] : []),
    ...(name === 'native-rounded' ? ['-video_track_timescale', '1000'] : []),
    ...(name === 'reordered-rounded' ? ['-bf', '4', '-b_strategy', '0', '-video_track_timescale', '16000'] : []),
    ...(name === 'variable' ? ['-fps_mode', 'vfr'] : []),
    ...(name === 'native-film-primaries' ? ['-x264-params', 'colorprim=film:transfer=bt709:colormatrix=bt709'] : []),
    ...(name === 'p3' ? ['-x264-params', 'colorprim=smpte432:transfer=bt709:colormatrix=bt709'] : []),
    ...(name === 'hevc' ? ['-c:v', 'libx265', '-x265-params', 'pools=1:frame-threads=1:log-level=error'] :
      ['-c:v', 'libx264']), '-threads:v', '1', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file('sample.mp4')]);
  if (name === 'rotated') {
    const version = execFileSync('ffmpeg', ['-version'], { encoding: 'utf8' });
    const modern = Number(/ffmpeg version (\d+)/.exec(version)?.[1]) >= 6;
    ffmpeg([...(modern ? ['-display_rotation', '90'] : []), '-i', file('sample.mp4'), '-c', 'copy',
      ...(!modern ? ['-metadata:s:v', 'rotate=90'] : []), file('rotated.mp4')]);
  }
  ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', String(duration), '-c:a', 'aac', file('sound.m4a')]);
  const base = 'https://public.bilivideo.com/';
  const video = { id: size.endsWith('x360') ? 16 : 32, codecs: name === 'hevc' ? 'hev1.1.6.L90' : 'avc1.42001f', frameRate: rate, width: Number(size.split('x')[0]),
    height: Number(size.split('x')[1]), baseUrl: base + 'selected-video' };
  const audio = { id: 30280, codecs: 'mp4a.40.2', bandwidth: 128000, baseUrl: base + 'selected-audio' };
  const downloads = [];
  const importer = createImporter({ ...options, supports25Fps, nativeVideo, fetch: async url => {
    if (url.pathname === '/x/web-interface/view') return Response.json({ code: 0, data: { title: name,
      pages: [{ page: 1, cid: 10, duration: 5 }, { page: 2, cid: 20, duration }] } });
    if (url.pathname === '/x/player/playurl') {
      assert.equal(url.searchParams.get('cid'), '20');
      return Response.json({ code: 0, data: { dash: { duration,
        video: [...(name === 'native' && !nativeVideo ? [{ ...video, id: 32, width: 854, baseUrl: base + 'nonmatch' }] : []),
          { ...video, id: 120, width: 3840, height: 2160, codecs: 'hev1.1.6.L153', baseUrl: base + '4k' }, video],
        audio: [{ ...audio, id: 30216, bandwidth: 32000, baseUrl: base + 'lower-audio' }, audio] } } });
    }
    downloads.push(url.pathname);
    assert.ok(['/selected-audio', '/selected-video'].includes(url.pathname));
    return new Response(readFileSync(file(url.pathname === '/selected-audio' ? 'sound.m4a' :
      name === 'rotated' ? 'rotated.mp4' : 'sample.mp4')));
  } });
  return { importer, downloads };
}

export async function syntheticImport(directory, row, supports25Fps = true, nativeVideo = false) {
  const [name, size] = row;
  const { importer, downloads } = publicTracks(directory, row, undefined, supports25Fps, nativeVideo);
  const output = join(directory, 'output.mp4');
  const duration = await importer({ source: { bvid: 'BV1TDyazeEuY', part: 2 }, workDir: directory,
    output, update() {}, signal: new AbortController().signal });
  assert.deepEqual(downloads, ['/selected-video', '/selected-audio']);
  const streams = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', output])).streams;
  const picture = streams.find(s => s.codec_type === 'video');
  if (name === 'oversized-opening') {
    const size = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=size',
      '-read_intervals', '%+#1', '-of', 'csv=p=0', join(directory, 'sample.mp4')], { encoding: 'utf8' });
    assert.ok(Number(size.trim()) > 128 * 1024);
  }
  if (name === 'native-film-primaries') {
    assert.equal(picture.color_primaries, 'film');
    const rgbHash = path => execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:v:0', '-pix_fmt', 'rgb24',
      '-threads:v', '1', '-f', 'hash', '-'], { encoding: 'utf8' });
    assert.equal(rgbHash(output), rgbHash(join(directory, 'sample.mp4')), 'all decoded film RGB frames');
  }
  if (name === 'variable' && !nativeVideo) {
    const rows = path => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
      'packet=pts_time', '-of', 'csv=p=0', path], { encoding: 'utf8' }).trim().split('\n').map(Number);
    const input = rows(join(directory, 'sample.mp4'));
    assert.ok(input.some((pts, i) => i > 0 && pts - input[i - 1] > 0.06), 'VFR source has a missing frame interval');
    const converted = rows(output);
    assert.equal(converted.length, 30);
    assert.ok(converted.every((pts, i) => Math.abs(pts - i / 30) < 0.000001), 'converted CFR timeline');
  }
  if (name === 'p3') assert.equal(picture.color_primaries, 'bt709');
  const direct = nativeVideo && ['oversized-opening', 'fragmented', 'film', 'film-23976', 'hd', 'standard', 'portrait', 'variable'].includes(name);
  assert.deepEqual([picture.width, picture.height], direct ? size.split('x').map(Number) : [852, 480], name);
  const direct25 = supports25Fps && name === 'broadcast';
  assert.ok(direct || (direct25 ? ['25/1'] : ['30/1', '30000/1001']).includes(picture.r_frame_rate), name + ' rate ' + picture.r_frame_rate);
  assert.ok(!picture.side_data_list?.some(side => side.rotation), name);
  assert.ok(duration >= 0.95 && Number(picture.duration) >= 0.95 && Number(streams.find(s => s.codec_type === 'audio').duration) >= 0.95);
  const [width, height] = size.split('x').map(Number);
  const portrait = name === 'rotated';
  const ratio = portrait ? height / width : width / height;
  const w = Math.min(picture.width, picture.height * ratio), h = Math.min(picture.height, picture.width / ratio);
  const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', output, '-frames:v', '1',
    '-pix_fmt', 'rgb24', '-threads:v', '1', '-f', 'rawvideo', 'pipe:1'], { maxBuffer: 4_000_000 });
  function pixel(x, y) {
    const at = 3 * (Math.floor(y) * picture.width + Math.floor(x));
    return [...rgb.subarray(at, at + 3)].map(channel => channel > 180 ? 1 : 0).join('');
  }
  const colors = [0.08, 0.92].flatMap(y => [0.08, 0.92].map(x =>
    pixel((picture.width - w) / 2 + x * w, (picture.height - h) / 2 + y * h)));
  assert.deepEqual(colors, portrait ? ['010', '110', '100', '001'] : ['100', '010', '001', '110'], name + ' corners');
  if (picture.width - w > 8) assert.equal(pixel((picture.width - w) / 2 - 3, 40 + (picture.height - h) / 2), '000');
  if (picture.height - h > 8) assert.equal(pixel(80 + (picture.width - w) / 2, (picture.height - h) / 2 - 3), '000');
  if (name.startsWith('native') || direct25 || direct) {
    const packets = (path, stream) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', stream,
      '-show_packets', '-show_data_hash', 'sha256', '-show_entries', 'packet=pts_time,dts_time,duration_time,data_hash',
      '-of', 'json', path])).packets;
    for (const [stream, original] of [['v:0', 'sample.mp4'], ['a:0', 'sound.m4a']]) {
      assert.deepEqual(packets(output, stream), packets(join(directory, original), stream), name + ' ' + stream);
    }
  }
  return { output, duration };
}

// Native-sized color bars keep fine edges while the inset pattern changes every picture.
// Loop the one-second GOP without re-encoding, then shift the authored packet timeline.
export function makeSteppedMovie(directory) {
  const second = join(directory, 'pattern.mp4'), movie = join(directory, 'stepped-hd.mp4');
  const run = args => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args]);
  run(['-f', 'lavfi', '-i', 'smptebars=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'testsrc2=s=96x96:r=30',
    '-filter_complex', '[0:v][1:v]overlay=10:10', '-t', '1', '-c:v', 'libx264', '-threads:v', '1', '-g', '30',
    '-bf', '0', '-pix_fmt', 'yuv420p', '-video_track_timescale', '16000', second]);
  // FFmpeg 5.1 flushes bitstream filters at each stream_loop EOF. Assemble the GOPs
  // first so the timestamp filter sees one continuous input.
  const loop = join(directory, 'pattern-loop.mp4');
  run(['-stream_loop', '-1', '-i', second, '-map', '0:v', '-frames:v', '20582', '-c:v', 'copy', loop]);
  const pts = n => 'round((' + n + '-0.5*gte(' + n + '\\,7211))*16000/30)';
  run(['-i', loop, '-f', 'lavfi', '-i', 'sine=sample_rate=48000', '-t', '686.05',
    '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-bsf:v', 'setts=time_base=1/16000:ts=' + pts('N') +
      ':duration=' + pts('N+1') + '-' + pts('N'), '-video_track_timescale', '16000', '-c:a', 'aac', '-b:a', '32k', movie]);
  return movie;
}

export async function coldSteppedImport(directory, movie, runtime) {
  const source = { bvid: 'BV1TDyazeEuY', part: 2 };
  const combined = readFileSync(movie);
  const paths = {};
  for (const [type, suffix] of [['v', 'mp4'], ['a', 'm4a']]) {
    const path = join(directory, 'original-' + type + '.' + suffix);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', movie, '-map', '0:' + type, '-c', 'copy', path]);
    paths['/' + type] = readFileSync(path);
  }
  paths['/movie'] = combined;
  let downloaded = 0, preparing;
  const importer = createImporter({ runtime, fetch: async url => {
    if (url.pathname.endsWith('/view')) return Response.json({ code: 0, data: { title: 'Synthetic timeline',
      pages: [{ page: 2, cid: 20, duration: 686 }] } });
    if (url.pathname.endsWith('/playurl')) {
      assert.equal(url.searchParams.get('cid'), '20');
      const base = 'https://public.bilivideo.com/';
      const data = url.searchParams.get('fnval') === '1' ? { quality: 64, timelength: 686050,
        durl: [{ order: 1, size: combined.length, url: base + 'movie' }] } : { dash: { duration: 686,
          video: [{ id: 64, width: 1280, height: 720, codecs: 'avc1.64001f', baseUrl: base + 'v' }],
          audio: [{ codecs: 'mp4a.40.2', baseUrl: base + 'a' }] } };
      return Response.json({ code: 0, data });
    }
    const bytes = paths[url.pathname];
    downloaded += bytes.length;
    return new Response(bytes);
  } });
  const output = join(directory, runtime.nativeVideo ? 'native-ready.mp4' : 'legacy-ready.mp4');
  const begin = performance.now();
  const duration = await importer({ source, workDir: directory, output, update(event) {
    if (event.status === 'preparing') preparing ??= performance.now();
  }, signal: new AbortController().signal });
  const end = performance.now();
  const { streams } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', output]));
  const video = streams.find(track => track.codec_type === 'video');
  const summary = { width: video.width, height: video.height, frames: Number(video.nb_frames), timeBase: video.time_base,
    downloaded, bytes: statSync(output).size, downloadMs: Math.round(preparing - begin),
    processingMs: Math.round(end - preparing), totalMs: Math.round(end - begin) };
  console.log(JSON.stringify(summary));
  if (runtime.nativeVideo) {
    assert.deepEqual([video.width, video.height, video.time_base, Number(video.nb_frames)], [1280, 720, '1/16000', 20582]);
    for (const type of ['v', 'a']) {
      const packets = path => execFileSync('ffprobe', ['-v', 'error', '-select_streams', type, '-show_packets',
        '-show_entries', 'packet=pts_time,dts_time,duration_time,data_hash', '-show_data_hash', 'sha256',
        '-of', 'compact', path], { maxBuffer: 12 * 1024 * 1024 });
      assert.ok(packets(output).equals(packets(movie)), type + ' packet hashes and timestamps through EOF');
    }
  } else assert.deepEqual([video.width, video.height], [852, 480]);
  return { output, duration };
}
