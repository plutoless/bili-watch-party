import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { formatRoomTime as clockTime } from '../../public/app.js';
import { Button } from './components/ui/button';
import type { RoomAction, RoomView } from './room-presentation';

type Active = Extract<RoomView, { actions: object }>;
type Action = (action: RoomAction, position?: number) => void;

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

export function ExitRoom({ view, onAction }: { view: Active; onAction: Action }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  return <>
    <Button className="exit" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>离场</Button>
    <dialog ref={dialog} className="sheet" aria-labelledby={headingId}>
      <h2 id={headingId}>{view.role === 'host' ? '要结束这场吗？' : '先离开座位？'}</h2>
      <p>{view.interrupted ? '仅离开会保留房间和原有的续播期限。' : '仅离开会保留房间。两人都离开后，房间将保存进度。'}</p>
      {view.role === 'host' && (view.actions.end || view.actions['end-interruption']) && <>
        <p>结束房间会停止两人的播放，原来的链接将失效。</p>
        <Button className="danger" disabled={(view.actions.end ?? view.actions['end-interruption']) !== 'enabled'} onClick={() => {
          dialog.current?.close(); onAction(view.actions.end ? 'end' : 'end-interruption');
        }}>结束房间</Button>
      </>}
      <a className="outline" href="/">仅离开房间</a>
      <form method="dialog"><Button type="submit" autoFocus>继续观看</Button></form>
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
      if (!document.fullscreenEnabled || !stage.current?.requestFullscreen) {
        setDisplayError('此浏览器无法全屏，可横屏继续观看。');
        return;
      }
      if (full) await document.exitFullscreen();
      else await stage.current?.requestFullscreen();
    } catch {
      setDisplayError('无法切换全屏，仍可在当前页面观看。');
    }
  }

  const toggle = view?.actions.play ? 'play' : 'pause';
  const showControls = !concealed || Boolean(view?.actions.allow);
  return <div id="room-preview" className={viewing ? 'player viewing' : 'player poster'} ref={stage} data-concealed={viewing && !showControls}
    role="region" aria-label="房间视频" hidden={!view}>
    <video id="rtc-video" ref={videoRef} hidden={!view?.hasVideo} playsInline
      disablePictureInPicture disableRemotePlayback aria-label="房间视频" />
    {viewing && view && <>
      <button className="screen-tap" aria-label={showControls ? '隐藏播放控件' : '显示播放控件'}
        onClick={() => setConcealed(!concealed)} />
      <div className="player-bar" hidden={!showControls}>
        {view.actions[toggle] && <Button id="rtc-toggle"
          aria-label={toggle === 'play' ? '继续播放' : '暂停'} aria-disabled={view.actions[toggle] === 'disabled'}
          onClick={() => { if (view.actions[toggle] === 'enabled') onAction(toggle); }}>
          {toggle === 'play' ? '▶' : 'Ⅱ'}</Button>}
        {view.position !== undefined && <span className="time">{clockTime(view.position)}{view.duration !== undefined && ' / ' + clockTime(view.duration)}</span>}
        {view.duration !== undefined && view.duration > 0 && view.position !== undefined &&
          <progress aria-label="播放进度" value={view.position} max={view.duration} />}
        {view.actions.seek && <Seek view={view} onAction={onAction} />}
        <Button className="fullscreen-toggle" aria-label={full ? '退出全屏' : '全屏'} onClick={() => void toggleFullscreen()}>
          <span>{full ? '退出全屏' : '全屏'}</span>
          <svg aria-hidden="true" viewBox="0 0 24 24">
            <path d={full ? 'M9 3v6H3m12-6v6h6M3 15h6v6m12-6h-6v6' : 'M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6'} />
          </svg>
        </Button>
        {full && <ExitRoom view={view} onAction={onAction} />}
      </div>
      <div className="fullscreen-feedback" role="status">
        {view.controlLabel && <b>{view.controlLabel} </b>}{feedback ?? view.feedback}
        {view.actions.allow && <Button disabled={view.actions.allow !== 'enabled'} onClick={() => onAction('allow')}>允许播放</Button>}
        {view.actions.renewAudience && <Button disabled={view.actions.renewAudience !== 'enabled'} onClick={() => onAction('renewAudience')}>重试本端播放授权</Button>}
        {view.role === 'host' && view.actions.renew && <Button disabled={view.actions.renew !== 'enabled'} onClick={() => onAction('renew')}>重试播放授权</Button>}
        {view.error}
      </div>
      {displayError && <p className="display-error" role="alert">{displayError}</p>}
    </>}
  </div>;
}
