import { useEffect } from 'react';
import { useGuestEntry } from './guest-entry';
import { messageOf, statusOf } from './host-api';
import type { InvitationPlayback } from './invitation-playback';

const statusLabels = {
  queued: '',
  downloading: '正在下载',
  preparing: '正在准备视频',
  publishing: '正在发布视频',
  ready: '视频已就绪',
  'media-expired': '公开视频已过期',
  failed: '导入失败',
  pending: '等待房主批准',
  waiting: '已获批准，等待视频导入完成。',
  expired: '邀请已过期或失效，请向房主索取新邀请。',
  full: '唯一访客席位已被占用。',
  ended: '房间已结束。',
};

type RoomSnapshot = {
  status: 'queued' | 'downloading' | 'preparing' | 'publishing' | 'ready' | 'media-expired' | 'failed' | 'ended';
  title?: string;
  bvid: string;
  part: number;
  partTitle?: string;
  mediaUrl?: string | null;
  mediaPublic?: boolean;
  error?: { message: string };
};
type Invitation = { state: 'pending'; requestId: string }
  | { state: 'approved'; room: RoomSnapshot }
  | { state: 'expired' | 'full' | 'ended' };

export function GuestInvitationPage({ roomId, playback }: { roomId: string; playback: InvitationPlayback }) {
  const { data, error } = useGuestEntry<Invitation>({
    endpoint: '/api/rooms/' + roomId + '/join',
    redeem: token => ({ token }),
    polls: result => result.state === 'pending' || result.state === 'approved',
    terminalStatus: 404,
    retryDelay: 2000,
  });
  const expired = statusOf(error) === 404;
  const room = !expired && data?.state === 'approved' && data.room.status !== 'ended' ? data.room : null;
  const mediaUrl = room?.mediaUrl;
  const mediaPublic = room?.mediaPublic;
  useEffect(() => {
    if (mediaUrl) playback.load(mediaUrl, mediaPublic);
    else playback.stop();
  }, [mediaPublic, mediaUrl, playback]);

  const status = expired ? 'expired'
    : data?.state === 'approved'
      ? (['queued', 'downloading', 'preparing', 'publishing'].includes(data.room.status) ? 'waiting' : data.room.status)
      : data?.state ?? 'queued';
  const pending = !expired && data?.state === 'pending' ? data : null;
  const warning = expired ? '' : error && error.name !== 'AbortError' ? messageOf(error) : room?.error?.message;

  return <>
    <div className="room-heading">
      <h1 id="title">{room?.title || '观影房间'}</h1>
      <p id="status" role="status" data-status={status}>{statusLabels[status]}</p>
      <p id="source-detail" className="hint" hidden={!room}>
        {room && [room.bvid, 'P' + room.part, room.partTitle].filter(Boolean).join(' · ')}
      </p>
    </div>
    <p id="room-error" className="error" role="alert">{warning}</p>
    <p id="request-code" className="hint" hidden={!pending}>
      {pending && '申请编号 ' + pending.requestId.slice(0, 8) + '（有多个申请时可用于核对）'}
    </p>
  </>;
}
