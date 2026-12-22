import { type ReactNode, type Ref, useEffect, useRef, useState } from 'react';
import { Button } from './components/ui/button';
import { WatchHeader } from './watch-header';
import { FilmTitle } from './film-title';
import { ExitRoom, RoomPlayer } from './room-player';
import './room-presentation.css';
import { Avatar, Companions, type Scene } from './companions';
import { Popcorn, type PopcornPort } from './popcorn';
import { RoomLinks, Ticket } from './room-ticket';
import { Conversation, type ConversationPort } from './conversation';
import './night.css';

type Control = 'enabled' | 'disabled';
type OpeningActions = { confirm?: Control; allow?: Control };
type PlaybackActions = { renewAudience?: Control; play?: Control; pause?: Control; seek?: Control };
type HostActions = { 'repair-480p'?: Control; 'end-interruption'?: Control; repair?: Control; renew?: Control; resume?: Control; cancel?: Control; retry?: Control; end?: Control };
export type RoomAction = keyof (OpeningActions & PlaybackActions & HostActions) | 'takeover';

type RoomStatus = 'queued' | 'downloading' | 'preparing' | 'publishing' | 'ready' | 'failed' | 'media-expired';
type TerminalStatus = 'occupied' | 'unauthorized' | 'superseded' | 'missing' | 'ended' | 'ending' |
  'end-unconfirmed' | 'finished' | 'expired' | 'room-expired' | 'playback-failed';
type Role = 'host' | 'guest';
type Download = {
  mac?: boolean;
  kind: 'movie' | 'video' | 'audio';
  receivedBytes: number;
  totalBytes?: number;
  bytesPerSecond?: number;
};
type RoomCopy = {
  conversation: ConversationPort;
  popcorn?: PopcornPort;
  download?: Download;
  title: string;
  viewingLink?: string;
  detail?: string;
  coverUrl?: string;
  part?: number;
  heading?: string;
  mood?: 'awake' | 'sleep' | 'puzzled';
  dim?: boolean;
  presence?: Record<Role, boolean>;
  hiddenSeats?: Role[];
  permissionSeats?: Role[];
  processingPercent?: number;
  sourceQuality?: string;
  label: string;
  controlLabel?: string;
  feedback: string;
  error: string;
  duration?: number;
  position?: number;
  savedPosition?: number;
  interrupted?: boolean;
  repairLabel?: string;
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
  occupied: '这个座有人啦。', unauthorized: '需要完整的票。', superseded: '换到另一页了。', missing: '没找到这场。',
  ended: '这场散场了。', ending: '正在散场…', 'end-unconfirmed': '房间已关闭。',
  expired: '这张票过期了。', finished: '下次还坐一起！', 'room-expired': '续播时间到了。', 'playback-failed': '播放中断了。',
};

type Active = Extract<RoomView, { actions: object }>;
function roomScene(view: RoomView): Scene | undefined {
  if (view.phase === 'loading' || view.phase === 'viewing') return;
  if (view.phase === 'terminal') return ['finished', 'ended', 'ending'].includes(view.status) ? 'bye' : 'error';
  if (view.mood === 'puzzled' || view.interrupted && view.phase === 'parked') return 'error';
  if (view.phase === 'parked' || view.phase === 'parking') return 'rest';
  if (view.presence?.host && view.presence.guest) return 'ready';
  if (view.presence?.host) return 'host';
  if (view.presence?.guest) return 'guest';
}

function byteLabel(bytes: number, digits = 1) {
  const unit = bytes >= 1_000_000 ? 'MB' : bytes >= 1000 ? 'KB' : 'B';
  const divisor = unit === 'MB' ? 1_000_000 : unit === 'KB' ? 1000 : 1;
  return Number((bytes / divisor).toFixed(digits)) + ' ' + unit;
}

function DownloadProgress({ download }: { download: Download }) {
  const { kind, receivedBytes, totalBytes, bytesPerSecond } = download;
  const known = totalBytes !== undefined && totalBytes > 0 && totalBytes >= receivedBytes;
  const subject = { movie: '影片', video: '视频轨', audio: '音轨' }[kind];
  return <div className="download-progress">
    <div><b role="status" id="status" data-status="downloading">{download.mac ? 'Mac' : '服务器'}正在下载{subject}</b>
      {known && <strong>{Math.floor(receivedBytes * 100 / totalBytes)}%</strong>}</div>
    <progress className="import-progress" aria-label={download.mac ? 'Mac 下载进度' : '服务器下载进度'}
      max={known ? totalBytes : 1} value={known ? receivedBytes : undefined} />
    <div><span>{known ? byteLabel(receivedBytes) + ' / ' + byteLabel(totalBytes) : '已下载 ' + byteLabel(receivedBytes)}</span>
      <span>{bytesPerSecond === undefined ? '测速中…' : byteLabel(bytesPerSecond, 2) + '/s'}</span></div>
  </div>;
}

function Seats({ view }: { view: Active }) {
  return <dl className="seats" aria-label="两人准备状态">
    {(['host', 'guest'] as const).map(seat => {
      const state = view.seats?.[seat];
      const unavailable = !view.presence?.[seat] ? '待入座' : view.hiddenSeats?.includes(seat) ? '在后台'
        : view.permissionSeats?.includes(seat) ? '待授权' : undefined;
      const prepared = !unavailable && (state === 'ready' || state === 'confirmed');
      const label = unavailable ?? (state === 'ready' ? '播放器就绪' : state === 'confirmed' ? '已准备' : '待确认');
      return <div key={seat}><dt><Avatar seat={seat} />{seat === 'host' ? '房主' : '搭档'}</dt>
        <dd className={prepared ? 'prepared' : undefined}>{prepared && <span aria-hidden="true">✓ </span>}{label}</dd>
      </div>;
    })}
  </dl>;
}

const cutoffFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

export function RoomPresentation({ view, videoRef, onAction, receiverFeedback }: {
  view: RoomView; videoRef: Ref<HTMLVideoElement>; onAction: (action: RoomAction, position?: number) => void;
  receiverFeedback?: ReactNode;
}) {
  const room = useRef<HTMLElement>(null);
  const [full, setFull] = useState(false);
  useEffect(() => {
    const changed = () => setFull(document.fullscreenElement === room.current);
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);
  const active = 'actions' in view ? view : undefined;
  const terminal = view.phase === 'terminal' ? view : undefined;
  const role = view.phase === 'loading' ? undefined : view.role;
  const host = role === 'host';
  const actions = active?.actions;
  function action(id: RoomAction, text: string, availability?: Control, secondary = false) {
    return availability && <Button id={id === 'retry' ? 'retry' : undefined} className={secondary ? 'secondary' : 'primary'}
      disabled={availability === 'disabled'} onClick={() => onAction(id)}>{text}</Button>;
  }
  const cinema = view.phase === 'viewing';
  const opening = view.phase === 'opening' && !view.interrupted && view.savedPosition === undefined &&
    view.status !== 'failed' && view.status !== 'media-expired';
  const scene = roomScene(view);
  const inviting = scene === 'host' && host && Boolean(active?.viewingLink) && !active?.dim && !actions?.allow;
  const confirm = action('confirm', active?.openingLabel ?? (host ? '开始一起看' : '加入观看'), actions?.confirm, inviting);
  const heading = active?.heading ?? (terminal ? terminalTitles[terminal.status] : '找座位中…');
  const theme = cinema || active?.dim ? ' dark' : scene === 'error' ? ' peach' : scene === 'guest' ? ' lilac' : '';
  return <section ref={room} className={'room-presentation lobby' + theme + (cinema ? ' cinema' : opening ? ' opening' : '')} aria-label="双人放映厅">
    <WatchHeader href="/">
      {cinema && host && <RoomLinks view={view} inviting={false} />}
      <span id="room-role">{role && <Avatar seat={role} />}{host ? '房主' : role ? '搭档' : terminal ? '访客' : ''}</span>
    </WatchHeader>
    <div className="composition">
      {!cinema && <div className="intro"><h1>{heading}</h1></div>}
      <RoomPlayer room={room} full={full} view={active} videoRef={videoRef} onAction={onAction} feedback={receiverFeedback} />
      {!cinema && <div className="scene">
        {active?.popcorn
          ? <Popcorn key={active.popcorn.attempt} port={active.popcorn} role={active.role}
              peer={!!active.presence?.[host ? 'guest' : 'host']} />
          : scene && <Companions scene={scene} />}
        {view.phase === 'opening' && <Seats view={view} />}
      </div>}
      <div className="panel">
        {active ? <>
          <div className="film-summary">
            {cinema ? <div className="film-detail">
              <div><FilmTitle id="title" title={active.title} heading />
                <p>{[active.part && 'P' + active.part, active.detail, active.sourceQuality].filter(Boolean).join(' · ')}</p>
              </div>
              <Companions scene="audience" />
              <ExitRoom view={active} onAction={onAction} />
            </div> : <Ticket view={active} />}
            {view.phase === 'opening' && view.status === 'downloading' && view.download
              ? <DownloadProgress download={view.download} />
              : <b id="status" role="status" className={scene === 'rest' && active.status === 'parked' ? 'sr-only' : undefined} data-status={active.status}>{active.label}</b>}
            {view.phase === 'opening' && !view.download && ['queued','downloading','preparing','publishing'].includes(view.status) &&
              <progress className="import-progress" aria-label="视频准备进度" max={100} value={active.processingPercent} />}
          </div>
          {active.resumeUntil !== undefined && !cinema &&
            <time dateTime={new Date(active.resumeUntil).toISOString()}>{cutoffFormat.format(active.resumeUntil)} 前可续播</time>}
          <p id="presence-status" role="status">{receiverFeedback ?? active.feedback}</p>
        </> : <>
          <p id="title" className="kicker">{terminal?.title ?? '观影房间'}</p>
          <p id="status" data-status={terminal?.status} role="status">{terminal?.label ?? '正在确认房间和你的席位。'}</p>
          {terminal?.status === 'occupied' && <p>在这里继续，原页面会退出。</p>}
        </>}
        <p id="room-error" className="error" role="alert">{view.error}</p>
        <footer className="room-actions">
          {active && <>
            {action('allow', '允许播放', actions?.allow)}
            {action('renewAudience', '重试本端播放授权', actions?.renewAudience)}
            {!inviting && confirm}
            {host && <>
              {action('resume', active.openingLabel ?? '发起续播', actions?.resume)}
              {action('repair', active.repairLabel ?? '处理后再试', actions?.repair)}
              {action('repair-480p', '转为 480p 后重试', actions?.['repair-480p'])}
              {actions?.['end-interruption'] && <ExitRoom view={active} onAction={onAction} />}
              {action('retry', '重试导入', actions?.retry)}
              {action('renew', '重试播放授权', actions?.renew)}
              {action('cancel', '取消开播', actions?.cancel, true)}
              {!cinema && <RoomLinks view={active} inviting={inviting}>{inviting && confirm}</RoomLinks>}
            </>}
          </>}
          {terminal?.status === 'occupied' && action('takeover', '在这台设备继续', 'enabled')}
          {terminal && <a className={scene === 'bye' ? 'primary' : 'back'} href="/">返回首页</a>}
        </footer>
      </div>
    </div>
    {active && <Conversation room={room} full={full} port={active.conversation} role={active.role} viewing={cinema} />}
  </section>;
}
