import { useEffect, useState } from 'react';
import { DeviceIcon } from './device-icon';

// Analyse the existing capture locally. Nothing here connects to an audio output.
export function MicrophoneLevel({ track }: { track: MediaStreamTrack }) {
  const [level, setLevel] = useState<number | null>(null);
  useEffect(() => {
    let context: AudioContext | undefined;
    let timer: number | undefined;
    try {
      context = new AudioContext();
      const source = context.createMediaStreamSource(new MediaStream([track]));
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      void context.resume().catch(() => {});
      timer = window.setInterval(() => {
        if (context?.state !== 'running') {
          setLevel(null);
          return;
        }
        if (track.muted || !track.enabled || track.readyState !== 'live') {
          setLevel(0);
          return;
        }
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const sample of samples) sum += sample * sample;
        const rms = Math.sqrt(sum / samples.length);
        setLevel(rms < 0.008 ? 0 : Math.min(100, Math.round(Math.sqrt(rms) * 170)));
      }, 80);
    } catch {
      // Meter support must never prevent sharing or require another capture.
      void context?.close().catch(() => {});
      return;
    }
    return () => {
      clearInterval(timer);
      void context.close().catch(() => {});
    };
  }, [track]);

  if (level === null) return <DeviceIcon name="audio" />;
  return <span className="input-level" role="meter" aria-label="麦克风输入电平"
    aria-valuemin={0} aria-valuemax={100} aria-valuenow={level}>
    {level === 0 ? <DeviceIcon name="audio" /> :
      [5, 12, 17, 23, 15, 10, 4].map(height =>
        <i key={height} style={{ height: 2 + height * level / 100 }} />)}
  </span>;
}
