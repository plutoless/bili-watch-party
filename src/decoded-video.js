// Matches the decoded publisher's parseRawColor contract. Missing tags decode as unknown.
const colorFields = {
  color_range: ['tv', 'pc'],
  color_space: ['bt709', 'fcc', 'bt470bg', 'smpte170m', 'smpte240m', 'bt2020nc', 'bt2020c'],
  color_primaries: ['bt709', 'bt470m', 'bt470bg', 'smpte170m', 'smpte240m', 'film', 'bt2020'],
  color_transfer: ['bt709', 'gamma22', 'gamma28', 'smpte170m', 'smpte240m', 'linear', 'iec61966-2-1',
    'bt2020-10', 'bt2020-12', 'smpte2084', 'arib-std-b67'],
};

export const knownProperty = value => typeof value === 'string' && !['', 'unknown', 'N/A', 'none'].includes(value);
export const needsColorConversion = stream => Object.entries(colorFields).some(([key, values]) =>
  knownProperty(stream[key]) && !values.includes(stream[key]));

export function nativeGeometry(width, height) {
  return [width, height].every(value => Number.isSafeInteger(value) && value >= 2 && value % 2 === 0) &&
    Math.max(width, height) <= 1280 && Math.min(width, height) <= 720;
}

// The local audio correction can preserve a zero-based picture track and insert
// leading silence for a measured positive AAC offset within its timeline.
export function delayedAacStart(video, audio) {
  const offset = Number(audio?.start_time);
  return video?.codec_name === 'h264' && video.pix_fmt === 'yuv420p' && video.width > 0 && video.height > 0 &&
    video.start_pts === 0 && audio?.codec_name === 'aac' && Number.isSafeInteger(audio.start_pts) && audio.start_pts > 0 &&
    Number.isFinite(offset) && offset > 0 && Number.isFinite(Number(video.duration)) && offset < Number(video.duration) &&
    Number(audio.duration) > 0 && Math.abs(offset + Number(audio.duration) - Number(video.duration)) <= 1;
}

export function videoMismatch(video, { width, height, videoCodec, rates, sampleAspects, nativeVideo }) {
  const mismatch = (reason, observed) => ({ code: 'unsupported-source', reason, observed });
  if (knownProperty(video.codec_name) && video.codec_name !== videoCodec ||
      knownProperty(video.pix_fmt) && video.pix_fmt !== 'yuv420p') return mismatch('codec');
  if (needsColorConversion(video)) return mismatch('color');
  if (video.side_data_list?.some(side => side.side_data_type === 'Display Matrix') ||
      /^[1-9]\d*:[1-9]\d*$/.test(video.sample_aspect_ratio) && !sampleAspects.includes(video.sample_aspect_ratio)) {
    return mismatch('aspect-orientation');
  }
  if (nativeVideo ? video.width > 0 && video.height > 0 && !nativeGeometry(video.width, video.height) :
      video.width > 0 && video.width !== width || video.height > 0 && video.height !== height) {
    return mismatch('resolution', { width: video.width, height: video.height });
  }
  if (!nativeVideo && /^[1-9]\d*\/[1-9]\d*$/.test(video.r_frame_rate) && !rates.includes(video.r_frame_rate)) {
    return mismatch('frame-rate', { frameRate: video.r_frame_rate });
  }
}
