import { useGuestEntry } from './guest-entry';
import { messageOf, statusOf, uuidPattern } from './host-api';
import { clearPairingAttempt, pairingAttempt } from './pairing-api';
import type { GuestPairing } from './pairing-api';

export function GuestPairingPage() {
  const { data, error } = useGuestEntry<GuestPairing>({
    endpoint: '/api/pairing/entry',
    redeem: pairingAttempt,
    consumed: clearPairingAttempt,
    accepted(entry) {
      if (entry.state === 'paired' && entry.roomId && uuidPattern.test(entry.roomId)) {
        location.replace('/rooms/' + entry.roomId);
      }
    },
    polls: entry => entry.state !== 'unpaired',
    terminalStatus: 409,
    retryDelay: 1500,
  });
  const status = statusOf(error) === 409 ? '请向房主索取新的配对邀请。'
    : data?.state === 'pending' ? '等待房主批准配对。申请编号 ' + data.requestId.slice(0, 8) + '。'
    : data?.state === 'paired' ? '已配对，等待房主新建观影。可收藏此入口。'
    : data?.state === 'unpaired' ? '此浏览器尚未配对，请向房主索取配对邀请。'
    : '正在连接服务…';

  return <section id="pair" className="panel form-panel paired-room">
    <div className="viewing-banner"><span>一起看</span><span>访客</span></div>
    <h1>搭档入口</h1>
    <p id="entry-status" role="status">{status}</p>
    <p id="entry-error" className="error" role="alert">{error && error.name !== 'AbortError' ? messageOf(error) : ''}</p>
  </section>;
}
