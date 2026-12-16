import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createImporter } from '../src/importer.js';

export function makeTailMovie(dir, { short = false, audioGap = false, audioStep = false, videoGap = false, displacedDTS = false } = {}) {
  const ffmpeg = args => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args]);
  const picture = join(dir, 'original-picture.mp4'), movie = join(dir, 'progressive-source.mp4');
  const sound = short ? 5.718413 : 61.718413;
  ffmpeg(['-f', 'lavfi', '-i', 'smptebars=s=700x480:r=25:d=' + (short ? 4 : 59.96),
    '-vf', "drawbox=x=0:y=0:w=35:h=35:color=red:t=fill:enable='gte(t," + (short ? 3.96 : 59.92) + ")'",
    '-c:v', 'libx264', '-threads:v', '1', '-g', '50', '-bf', '0', '-video_track_timescale', '1000', picture]);
  const step = '+if(eq(N\\,40)\\,8\\,0)';
  ffmpeg(['-i', picture, '-f', 'lavfi', '-i', 'sine=r=44100:d=' + sound, '-map', '0:v', '-map', '1:a',
    '-c:v', 'copy', '-bsf:v', 'setts=pts=PTS' + step + ':dts=DTS' + (displacedDTS ? '-if(eq(N\\,30)\\,8\\,0)' : videoGap ? '' : step), '-video_track_timescale', '1000',
    '-c:a', 'aac', '-aac_pns', '0', ...(audioStep ? ['-bsf:a', 'setts=ts=PTS+3*between(N\\,8\\,30)'] : []), ...(audioGap ? ['-bsf:a', 'noise=drop=eq(n\\,80)'] : []),
    '-movflags', '+faststart+use_metadata_tags', '-metadata', 'bili_verified_audio_tail=1', movie]);
  return { movie, sound, listedMs: short ? Math.round(sound * 1000) : 62000 };
}

export async function importTailMovie(dir, { movie, sound, listedMs }, {
  runtime, progressive, dash, response, listingSize, onVerifiedAudioTail,
} = {}) {
  const bytes = await readFile(movie);
  const importer = createImporter({ runtime, fetch: async url => {
    if (url.pathname.endsWith('/view')) return Response.json({ code: 0, data: {
      title: 'Synthetic', pages: [{ page: 2, cid: 20, duration: Math.floor(sound) }] } });
    if (url.pathname.endsWith('/playurl')) {
      assert.equal(url.searchParams.get('cid'), '20');
      const data = url.searchParams.get('fnval') === '1' ? { cid: 20, timelength: listedMs,
        durl: [{ order: 1, size: listingSize ?? bytes.length, url: 'https://public.bilivideo.com/movie' }], ...progressive } :
        { cid: 20, timelength: Math.round(sound * 1000), dash: { duration: Math.ceil(sound) }, ...dash };
      return Response.json({ code: 0, data });
    }
    if (response) return response(url.pathname, bytes);
    assert.equal(url.pathname, '/movie');
    return new Response(bytes);
  } });
  const output = join(dir, 'ready.mp4');
  const duration = await importer({ source: { bvid: 'BV1TDyazeEuY', part: 2 }, workDir: dir, output,
    update() {}, onVerifiedAudioTail, signal: new AbortController().signal });
  return { output, duration };
}
