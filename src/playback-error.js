import { ImportError } from './importer.js';

const causes = {
  'frame-rate': '播放器无法处理这段视频的帧率。',
  resolution: '播放器无法处理这段视频的画面尺寸。',
  'aspect-orientation': '播放器无法正确还原画面比例或方向。',
  color: '播放器无法还原这段视频的色彩格式。',
  codec: '播放器无法解码这段视频的音频或画面格式。',
  'missing-tracks': '这段视频缺少完整、可用的音轨和画面。',
  timing: '这段视频的音画时间戳不兼容。',
  format: '此视频不符合当前 RTC 播放配置。',
};

export function playbackError(error) {
  if (error instanceof ImportError) return new ImportError(error.code).toJSON();
  if (error?.code === 'unsupported-source') {
    const code = error.reason === 'delayed-aac' ? 'timing' : Object.hasOwn(causes, error.reason) ? error.reason : 'format';
    const { frameRate, width, height } = error.observed ?? {};
    const dimension = value => Number.isSafeInteger(value) && value > 0 && value <= 65535;
    const observed = code === 'frame-rate' && /^[1-9]\d{0,8}\/[1-9]\d{0,8}$/.test(frameRate) ? { frameRate } :
      code === 'resolution' && dimension(width) && dimension(height) ? { width, height } : undefined;
    return { code, message: causes[code], retryable: false, ...(observed && { observed }) };
  }
  if (error?.code === 'decoder-refused') return { code: 'decoder-refused', message: '播放器未能解码指定位置的画面和音频。', retryable: true };
  if (error?.code === 'rtc-credentials-expired') return { code: 'rtc-credentials-expired', message: '播放授权已过期。', retryable: true };
  return error?.code === 'rtc-connection-interrupted' || error?.code === 'rtc-service' ?
    { code: 'rtc-service', message: '播放服务连接暂时中断。', retryable: true } :
    { code: 'unknown', message: '播放器未能完成准备，原因尚未确定。', retryable: true };
}
