import { useEffect, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { Button } from './components/ui/button';
import type { RoomAction, RoomView } from './room-presentation';

type Active = Extract<RoomView, { actions: object }>;
type Action = (action: RoomAction, position?: number) => void;

export function clockTime(value: number) {
  const seconds = Math.floor(value);
  return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
}

function Seek({ view, onAction }: { view: Active; onAction: Action }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [target, setTarget] = useState(0);
  const max = Math.max(0, Math.ceil(view.duration ?? 0) - 1);
  const enabled = view.actions.seek === 'enabled' && (view.duration ?? 0) > 0;

  return <>
    <Button className="seek-open" aria-label="跳转播放进度" aria-haspopup="dialog" disabled={!enabled}
      onClick={() => {
        setTarget(Math.min(max, Math.floor(view.position ?? 0)));
        dialog.current?.showModal();
      }}>跳转</Button>
    <dialog className="sheet seek-sheet" ref={dialog} aria-labelledby="seek-title">
      <div className="sheet-bar"><b id="seek-title">跳转播放进度</b><form method="dialog"><Button type="submit" variant="text">取消</Button></form></div>
      <output className="request-code" htmlFor="seek-position">{clockTime(target)}</output>
      <label htmlFor="seek-position">选择两人继续观看的位置</label>
      <input type="range" id="seek-position" min="0" max={max} step="1" value={target}
        aria-valuetext={clockTime(target)} onChange={event => setTarget(event.target.valueAsNumber)} />
      <Button className="primary" disabled={!enabled || target > max} onClick={() => {
        dialog.current?.close();
        onAction('seek', target);
      }}>跳到 {clockTime(target)}</Button>
    </dialog>
  </>;
}

export function RoomPlayer({ view, videoRef, onAction, feedback }: {
  view?: Active; videoRef: Ref<HTMLVideoElement>; onAction: Action; feedback?: ReactNode;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const [concealed, setConcealed] = useState(false);
  const [displayError, setDisplayError] = useState('');
  const viewing = view?.phase === 'viewing';
  useEffect(() => {
    const changed = () => {
      setFull(document.fullscreenElement === stage.current);
      setConcealed(false);
    };
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);
  useEffect(() => {
    if (!viewing && document.fullscreenElement === stage.current && stage.current) {
      void document.exitFullscreen().catch(() => {});
    }
  }, [viewing]);

  async function toggleFullscreen() {
    try {
      setDisplayError('');
      if (full) await document.exitFullscreen();
      else await stage.current?.requestFullscreen();
    } catch {
      setDisplayError('无法切换全屏，仍可在当前页面观看。');
    }
  }

  const toggle = view?.actions.play ? 'play' : 'pause';
  const showControls = !concealed || Boolean(view?.actions.allow);
  return <div id="room-preview" className={viewing ? 'player viewing' : 'player poster'} ref={stage}
    role="region" aria-label="房间视频" hidden={!view}>
    <video id="rtc-video" ref={videoRef} hidden={!view?.hasVideo} playsInline
      disablePictureInPicture disableRemotePlayback aria-label="房间视频" />
    {viewing && view && <>
      <button className="screen-tap" aria-label={showControls ? '隐藏播放控件' : '显示播放控件'}
        onClick={() => setConcealed(!concealed)} />
      <div className="player-bar" hidden={!showControls}>
        {view.role === 'host' && view.actions[toggle] && <Button id="rtc-toggle"
          aria-label={toggle === 'play' ? '播放' : '暂停'} aria-disabled={view.actions[toggle] === 'disabled'}
          onClick={() => { if (view.actions[toggle] === 'enabled') onAction(toggle); }}>
          {toggle === 'play' ? '▶' : 'Ⅱ'}</Button>}
        {view.position !== undefined && <span className="time">{clockTime(view.position)}{view.duration !== undefined && ' / ' + clockTime(view.duration)}</span>}
        {view.duration !== undefined && view.duration > 0 && view.position !== undefined &&
          <progress aria-label="播放进度" value={view.position} max={view.duration} />}
        {view.role === 'host' && view.actions.seek && <Seek view={view} onAction={onAction} />}
        {document.fullscreenEnabled && <Button onClick={() => void toggleFullscreen()}>{full ? '退出全屏' : '全屏'}</Button>}
      </div>
      {full && <div className="fullscreen-feedback">
        {feedback ?? view.feedback}
        {view.actions.allow && <Button disabled={view.actions.allow !== 'enabled'} onClick={() => onAction('allow')}>允许播放</Button>}
        {view.error}
      </div>}
      {displayError && <p className="display-error" role="alert">{displayError}</p>}
    </>}
  </div>;
}
