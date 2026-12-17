import { useState, type ReactNode, type Ref } from 'react';
import { Button } from './components/ui/button';
import { WatchHeader } from './watch-header';
import { formatRoomTime as clockTime } from '../../public/app.js';
import { RoomPlayer } from './room-player';
import './room-presentation.css';

type Control = 'enabled' | 'disabled';
type OpeningActions = { confirm?: Control; allow?: Control };
type PlaybackActions = { renewAudience?: Control; play?: Control; pause?: Control; seek?: Control };
type HostActions = { repair?: Control; renew?: Control; resume?: Control; cancel?: Control; retry?: Control; end?: Control };
export type RoomAction = keyof (OpeningActions & PlaybackActions & HostActions) | 'takeover';

type RoomStatus = 'queued' | 'downloading' | 'preparing' | 'publishing' | 'ready' | 'failed' | 'media-expired';
type TerminalStatus = 'occupied' | 'unauthorized' | 'superseded' | 'missing' | 'ended' | 'ending' |
  'end-unconfirmed' | 'finished' | 'expired' | 'room-expired' | 'playback-failed';
type Role = 'host' | 'guest';
type RoomCopy = {
  title: string;
  viewingLink?: string;
  detail?: string;
  sourceQuality?: string;
  label: string;
  feedback: string;
  error: string;
  duration?: number;
  position?: number;
  savedPosition?: number;
  resumeUntil?: number;
  seats?: Record<Role, 'idle' | 'confirmed' | 'ready'>;
  openingLabel?: string;
  hasVideo: boolean;
};
type RoomPhase =
  | { phase: 'opening'; status: RoomStatus }
  | { phase: 'viewing'; status: 'playing' | 'paused' }
  | { phase: 'parking'; status: 'parking' }
  | { phase: 'parked'; status: 'parked' };
type RoomAccess =
  | { role: 'host'; actions: OpeningActions & PlaybackActions & HostActions }
  | { role: 'guest'; actions: OpeningActions & PlaybackActions & Partial<Record<keyof HostActions, never>> };

export type RoomView = (RoomCopy & RoomPhase & RoomAccess)
  | { phase: 'terminal'; status: TerminalStatus; label: string; title: string; role?: Role; error?: string }
  | { phase: 'loading'; error?: string };

const terminalTitles: Record<TerminalStatus, string> = {
  occupied: '此席位正在使用', unauthorized: '需要访问权限', superseded: '已在另一页打开', missing: '找不到房间',
  ended: '房间已结束', ending: '正在结束…', 'end-unconfirmed': '已关闭房间访问',
  expired: '房间已过期', finished: '影片已播完', 'room-expired': '续播期限已过', 'playback-failed': '本场播放中断',
};

function SeatRows({ seats, role }: { seats: NonNullable<RoomCopy['seats']>; role: Role }) {
  return <dl className="rows" aria-label="两人准备状态">
    {(['host', 'guest'] as const).map(seat => {
      const state = seats[seat];
      const label = state === 'ready' ? '播放器就绪' : state === 'confirmed' ? '已准备'
        : seat === 'host' ? '待就绪' : '待加入';
      return <div key={seat}><dt>{seat === 'host' ? '房主' : role === 'guest' ? '你' : '搭档'}</dt>
        <dd><i className={'dot' + (state === 'idle' ? '' : ' on')} />{label}</dd></div>;
    })}
  </dl>;
}

const cutoffFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

function RoomLinks({ viewingLink }: { viewingLink: string }) {
  const [feedback, setFeedback] = useState('');
  const [manualLink, setManualLink] = useState('');
  async function copy(link: string, label: string) {
    try {
      await navigator.clipboard.writeText(link);
      setManualLink('');
      setFeedback(label + '已复制');
    } catch {
      setManualLink(link);
      setFeedback('请手动复制' + label);
    }
  }
  return <div className="room-links">
    <Button onClick={() => void copy(new URL(viewingLink, location.origin).href, '观看链接')}>邀请搭档</Button>
    <Button onClick={() => void copy(location.href, '管理链接')}>保存管理链接</Button>
    <p role="status">{feedback}</p>
    {manualLink && <input aria-label={feedback} value={manualLink} readOnly onFocus={e => e.target.select()} />}
  </div>;
}

export function RoomPresentation({ view, videoRef, onAction, receiverFeedback }: {
  view: RoomView; videoRef: Ref<HTMLVideoElement>; onAction: (action: RoomAction, position?: number) => void;
  receiverFeedback?: ReactNode;
}) {
  const active = 'actions' in view ? view : undefined;
  const terminal = view.phase === 'terminal' ? view : undefined;
  const role = view.phase === 'loading' ? undefined : view.role;
  const host = role === 'host';
  const actions = active?.actions;
  function action(id: RoomAction, text: string, availability?: Control, secondary = false) {
    return availability && <Button id={id === 'retry' ? 'retry' : undefined} className={secondary ? 'secondary' : 'primary'}
      disabled={availability === 'disabled'} onClick={() => onAction(id)}>{text}</Button>;
  }
  return <section className="room-presentation" aria-labelledby="title">
    <WatchHeader href="/">
      <span id="room-role">{host ? '房主' : role ? '搭档' : terminal ? '访客' : ''}</span>
    </WatchHeader>
    <RoomPlayer view={active} videoRef={videoRef} onAction={onAction} feedback={receiverFeedback} />
    {active ? <>
      <div className="room-heading">
        <h1 id="title">{active.title}</h1>
        {active.duration !== undefined && <span className="time">{clockTime(active.duration)}</span>}
      </div>
      {active.detail && active.detail !== active.title && <p id="source-detail" className="hint">{active.detail}</p>}
      <div className="room-data">
        <div className="status-row"><span>{active.phase === 'viewing' ? '播放状态' : '房间状态'}</span>
          <b id="status" role="status" data-status={active.status}>{active.label}</b></div>
        <div className="status-row"><span>片源分辨率</span><span>{active.sourceQuality ?? '暂未确认'}</span></div>
        {view.phase === 'opening' && active.seats && <SeatRows seats={active.seats} role={active.role} />}
        {active.savedPosition !== undefined && <dl className="rows">
          <div><dt>保存进度</dt><dd>{clockTime(active.savedPosition)}</dd></div>
          {active.resumeUntil !== undefined && <div><dt>续播截止</dt><dd>
            <time dateTime={new Date(active.resumeUntil).toISOString()}>{cutoffFormat.format(active.resumeUntil)}</time>
          </dd></div>}
        </dl>}
        <p id="presence-status" role="status">{receiverFeedback ?? active.feedback}</p>
      </div>
    </> : <div className="entry-block">
      <p id="title" className="kicker">{terminal?.title ?? '观影房间'}</p>
      <h1>{terminal ? terminalTitles[terminal.status] : '正在连接房间…'}</h1>
      <p id="status" data-status={terminal?.status} role="status">{terminal?.label ?? '正在获取房间和席位状态。'}</p>
    </div>}
    <p id="room-error" className="error" role="alert">{view.error}</p>
    <footer className="room-actions">
      {active && <>
        {action('allow', '允许播放', actions?.allow)}
        {action('renewAudience', '重试本端播放授权', actions?.renewAudience)}
        {action('confirm', active.openingLabel ?? (host ? '开始一起看' : '加入观看'), actions?.confirm)}
        {host && <>
          {active.viewingLink && <RoomLinks viewingLink={active.viewingLink} />}
          {action('resume', active.openingLabel ?? '继续播放', actions?.resume)}
          {action('cancel', '取消开播', actions?.cancel, true)}
          {action('repair', '处理后再试', actions?.repair)}
          {action('retry', '重试导入', actions?.retry)}
          {action('renew', '重试播放授权', actions?.renew)}
          {action('end', '结束房间', actions?.end, true)}
        </>}
      </>}
      {terminal?.status === 'occupied' && action('takeover', '在这台设备继续', 'enabled')}
      {(host || terminal?.status === 'missing') && <a className="back" href="/">返回首页</a>}
    </footer>
  </section>;
}
