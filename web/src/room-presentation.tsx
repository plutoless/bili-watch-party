import type { FormEvent, ReactNode, Ref } from 'react';
import { Button } from './components/ui/button';
import './room-presentation.css';

type Control = 'enabled' | 'disabled';
type OpeningActions = { confirm?: Control; allow?: Control };
type HostActions = { resume?: Control; cancel?: Control; retry?: Control; play?: Control; pause?: Control; seek?: Control; end?: Control };
export type RoomAction = keyof (OpeningActions & HostActions) | 'sign-in';

type RoomStatus = 'queued' | 'downloading' | 'preparing' | 'publishing' | 'ready' | 'failed' | 'media-expired';
type TerminalStatus = 'unauthorized' | 'superseded' | 'missing' | 'ended' | 'ending' |
  'end-unconfirmed' | 'finished' | 'room-expired' | 'playback-failed';
type Role = 'host' | 'guest';
type RoomCopy = {
  title: string;
  detail?: string;
  label: string;
  feedback: string;
  error: string;
  duration?: number;
  position?: number;
  openingLabel?: string;
  hasVideo: boolean;
};
type RoomPhase =
  | { phase: 'opening'; status: RoomStatus }
  | { phase: 'viewing'; status: 'playing' | 'paused' }
  | { phase: 'parking'; status: 'parking' }
  | { phase: 'parked'; status: 'parked' };
type RoomAccess =
  | { role: 'host'; actions: OpeningActions & HostActions }
  | { role: 'guest'; actions: OpeningActions & Partial<Record<keyof HostActions, never>> };

export type RoomView = (RoomCopy & RoomPhase & RoomAccess)
  | { phase: 'terminal'; status: TerminalStatus; label: string; title: string; role?: Role; error?: string }
  | { phase: 'loading'; error?: string };

function Preview({ active, videoRef, receiverFeedback }: {
  active?: RoomCopy; videoRef: Ref<HTMLVideoElement>; receiverFeedback?: ReactNode;
}) {
  const seconds = active?.duration === undefined ? undefined : Math.floor(active.duration);
  return (
    <div id="room-preview" hidden={!active} className={active?.hasVideo ? 'has-video' : undefined}
      role="region" aria-label="房间视频">
      <video id="rtc-video" ref={videoRef} hidden={!active?.hasVideo} playsInline
        disablePictureInPicture disableRemotePlayback aria-label="房间视频" />
      <p id="presence-status" role="status">{receiverFeedback ?? active?.feedback}</p>
      {seconds !== undefined && (
        <span id="room-duration">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
      )}
    </div>
  );
}

export function RoomPresentation({ view, videoRef, onAction, receiverFeedback }: {
  view: RoomView; videoRef: Ref<HTMLVideoElement>; onAction: (action: RoomAction, position?: number) => void;
  receiverFeedback?: ReactNode;
}) {
  const active = 'actions' in view ? view : undefined;
  const { role, title = '观影房间', status, label = '正在连接服务…' } = view.phase === 'loading' ? {} : view;
  const host = role === 'host';
  const viewing = view.phase === 'viewing';
  const actions = active?.actions;
  const toggle = actions?.play ? 'play' : 'pause';
  const toggleState = actions?.[toggle];
  // Keep the same video node across opening, playback and rejoin.
  const preview = <Preview key="preview" active={active} videoRef={videoRef} receiverFeedback={receiverFeedback} />;
  const heading = (
    <div key="heading" className="room-heading">
      <h1 id="title">{title}</h1>
      <p id="status" role="status" data-status={status}>{label}</p>
      {active?.detail && active.detail !== title && <p id="source-detail" className="hint">{active.detail}</p>}
    </div>
  );

  function action(id: RoomAction, text: string, availability: Control | undefined, secondary = false) {
    if (!availability) return null;
    return (
      <Button id={id === 'retry' ? 'retry' : undefined} className={secondary ? 'secondary' : undefined}
        disabled={availability === 'disabled'} onClick={() => onAction(id)}>{text}</Button>
    );
  }

  function seek(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const position = event.currentTarget.querySelector('input')?.valueAsNumber;
    if (position !== undefined && Number.isFinite(position)) onAction('seek', position);
  }

  return (
    <section className="panel room-panel paired-room room-presentation" aria-labelledby="title">
      {role && (
        <div className="viewing-banner">
          <a href={host ? '/' : '/pair'}>一起看</a>
          <span id="room-role">{host ? '房主' : '访客'}</span>
        </div>
      )}
      {viewing ? [preview, heading] : [heading, preview]}
      {active && actions && (actions.confirm || actions.allow || (host && (actions.resume || actions.cancel))) && (
        <div id="room-opening-actions" className="actions">
          {action('confirm', active.openingLabel ?? (host ? '开始一起看' : '加入观看'), actions.confirm)}
          {host && action('resume', active.openingLabel ?? '继续播放', actions.resume)}
          {action('allow', '允许播放', actions.allow)}
          {host && action('cancel', '取消开播', actions.cancel, true)}
        </div>
      )}
      {active && host && actions && (actions.play || actions.pause || actions.seek || actions.end) && (
        <div id="rtc-controls" className="actions">
          {toggleState && (
            <Button id="rtc-toggle" aria-disabled={toggleState === 'disabled'}
              onClick={() => { if (toggleState === 'enabled') onAction(toggle); }}>
              {toggle === 'play' ? '播放' : '暂停'}
            </Button>
          )}
          {actions.seek && (
            <form id="rtc-seek-form" className="actions" onSubmit={seek}>
              <label htmlFor="rtc-seek">跳转至（秒）</label>
              <input id="rtc-seek" type="number" min={0} max={active.duration} step="any" required
                placeholder={active.position === undefined ? undefined : String(active.position)} />
              <Button id="rtc-seek-button" type="submit" disabled={actions.seek === 'disabled'}>跳转</Button>
            </form>
          )}
          {action('end', '结束房间', actions.end, true)}
        </div>
      )}
      <p id="room-error" className="error" role="alert">{view.error}</p>
      {host && action('retry', '重试导入', actions?.retry)}
      {status === 'unauthorized' && action('sign-in', '房主登录', 'enabled', true)}
      {(host || (!role && status === 'missing')) && <a href="/" className="back">返回首页</a>}
    </section>
  );
}
