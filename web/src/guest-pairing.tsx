import { WatchHeader } from './watch-header';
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
  const invalid = statusOf(error) === 409;
  const redeeming = Boolean(location.hash);
  const pending = !invalid && data?.state === 'pending' && !redeeming ? data : null;
  const paired = !invalid && !redeeming && data?.state === 'paired';
  const title = invalid ? '邀请已失效' : redeeming ? '正在打开邀请…' : pending ? '等待房主批准配对'
    : paired ? '已配对，等待房主新建观影' : data ? '需要房主邀请' : '正在连接…';
  return <section id="pair">
    <WatchHeader>搭档</WatchHeader>
    <div className="entry-block">
      <p className="kicker">搭档入口</p>
      <div id="entry-status" role="status">
        <h1>{title}</h1>
        {invalid ? <p>请房主重新生成配对邀请，再打开新链接。</p>
          : pending ? <><p>把下面的申请编号告诉房主。</p><strong className="request-code">{pending.requestId.slice(0, 8)}</strong></>
          : paired ? <><p>房主选好视频后，这里会自动进房。</p><div className="fact"><span>固定入口 · 可收藏此页</span><code>/pair</code></div></>
          : redeeming ? <p>正在核对邀请并提交配对申请。</p>
          : data ? <p>此浏览器尚未配对，请房主打开「搭档管理」，把配对邀请发给你。</p> : null}
      </div>
      <p id="entry-error" className="error" role="alert">{error && error.name !== 'AbortError' ? messageOf(error) : ''}</p>
    </div>
  </section>;
}
