import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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

export function publicTracks(directory, [name, size, rate], duration = name === 'native-rounded' ? 1.034 : 1, supports25Fps = true, nativeVideo = false) {
  const file = part => join(directory, part);
  const ffmpeg = args => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args]);
  const corners = ['red', 'lime', 'blue', 'yellow'].map((color, index) =>
    `drawbox=x=${index % 2 ? 'iw*0.8' : '0'}:y=${index >= 2 ? 'ih*0.8' : '0'}:w=iw*0.2:h=ih*0.2:c=${color}:t=fill`);
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=' + size + ':rate=' + rate, '-t', String(duration),
    '-vf', [...corners, ...(name === 'variable' ? ["select='not(eq(mod(n,5),2))'"] : [])].join(','),
    ...(name === 'native-rounded' ? ['-video_track_timescale', '1000'] : []),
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
  const importer = createImporter({ supports25Fps, nativeVideo, fetch: async url => {
    if (url.pathname === '/x/web-interface/view') return Response.json({ code: 0, data: { title: name,
      pages: [{ page: 1, cid: 10, duration: 5 }, { page: 2, cid: 20, duration }] } });
    if (url.pathname === '/x/player/playurl') {
      assert.equal(url.searchParams.get('cid'), '20');
      return Response.json({ code: 0, data: { dash: { duration,
        video: [...(name === 'native' ? [{ ...video, id: 32, width: 854, baseUrl: base + 'nonmatch' }] : []),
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
  const direct = nativeVideo && ['film', 'film-23976', 'hd', 'standard', 'portrait', 'variable'].includes(name);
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
