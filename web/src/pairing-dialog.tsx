import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { Ref } from 'react';
import { Button } from './components/ui/button';
import { Input } from './components/ui/input';
import { messageOf, statusOf } from './host-api';
import { getPairing, managePairing } from './pairing-api';
import type { HostPairing, PairingAction } from './pairing-api';

const pairingKey = ['host-pairing'] as const;
const actionKey = ['manage-pairing'] as const;
const headings = { unpaired: '邀请搭档', invited: '把邀请发给搭档', pending: '核对配对申请', paired: '你们已配对' };
const labels = {
  unpaired: '还没有配对的搭档。',
  invited: '请让搭档在自己的浏览器中打开邀请链接。',
  paired: '已配对。搭档可收藏固定入口，下次直接进入最新观影。',
};

export function PairingDialog({ dialog, open, onClose, onUnauthorized }: {
  dialog: Ref<HTMLDialogElement>;
  open: boolean;
  onClose: () => void;
  onUnauthorized: () => void;
}) {
  const client = useQueryClient();
  const [inviteFrom, setInviteFrom] = useState<Extract<HostPairing, { state: 'invited' | 'unpaired' }>>();
  const action = useMutation({
    mutationKey: actionKey,
    mutationFn: managePairing,
    async onMutate(change) {
      const previous = client.getQueryData<HostPairing>(pairingKey);
      // A poll started before this action must not overwrite the new server state.
      await client.cancelQueries({ queryKey: pairingKey });
      if (change.action === 'invite') {
        if (previous?.state === 'unpaired' || previous?.state === 'invited') setInviteFrom(previous);
        return previous;
      }
    },
    async onSuccess(next, change, previous) {
      // Closing the dialog can start a homepage read while this action is in flight.
      await client.cancelQueries({ queryKey: pairingKey });
      const observed = client.getQueryData<HostPairing>(pairingKey);
      if (previous && observed && observed !== previous) {
        // A completed read also saw a change. Refresh to establish their server order.
        void client.invalidateQueries({ queryKey: pairingKey });
        return;
      }
      if (change.action === 'revoke') setInviteFrom(undefined);
      client.setQueryData(pairingKey, next);
    },
    networkMode: 'always',
  });
  const pairing = useQuery({
    queryKey: pairingKey,
    queryFn: ({ signal }) => getPairing(signal),
    enabled: open && !action.isPending,
    retry: false,
    refetchInterval: 1500,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    networkMode: 'always',
  });
  const state = pairing.data;
  const replacing = inviteFrom?.state === 'invited';
  const awaitingInvite = inviteFrom && (state?.state === 'unpaired' ||
    (replacing && state?.state === 'invited' && state.token === inviteFrom.token));
  const inviteRetry = awaitingInvite && !(action.isPending && action.variables.action === 'invite');
  const inviteWarning = replacing ? '尚未确认邀请链接是否已更换。请暂缓分享旧链接，你可以重试更换。'
    : '尚未确认配对邀请是否已生成。你可以重新生成邀请。';
  const hasInviteFeedback = action.context?.state === 'unpaired' || action.context?.state === 'invited';
  const actionError = statusOf(action.error) === 401 || (!hasInviteFeedback && pairing.dataUpdatedAt <= action.submittedAt)
    ? action.error : null;
  const error = actionError ?? pairing.error;

  useEffect(() => {
    if (!open || statusOf(error) !== 401) return;
    setInviteFrom(undefined);
    action.reset();
    onUnauthorized();
    client.removeQueries({ queryKey: pairingKey });
  }, [action, client, error, onUnauthorized, open]);

  useEffect(() => {
    if (!action.isPending && inviteFrom && state && !awaitingInvite) setInviteFrom(undefined);
  }, [action.isPending, awaitingInvite, inviteFrom, state]);

  function submit(change: PairingAction) {
    if (client.isMutating({ mutationKey: actionKey })) return;
    action.mutate(change);
  }

  const busy = action.isPending;
  const pending = state?.state === 'pending' ? state : null;
  const link = state?.state === 'invited' && !awaitingInvite ? location.origin + '/pair#' + state.token
    : state?.state === 'paired' ? location.origin + '/pair' : '';

  const inviteLabel = (awaitingInvite ? replacing : state?.state !== 'unpaired') ? '更换配对邀请' : '生成配对邀请';
  const heading = state ? headings[state.state] : '正在读取配对状态…';

  return <dialog id="pairing-tools" ref={dialog} aria-labelledby="pairing-title" onClose={() => {
    void client.cancelQueries({ queryKey: pairingKey });
    onClose();
  }}>
    <div className="sheet-bar"><b id="pairing-title">搭档管理</b><form method="dialog"><Button variant="text" type="submit" aria-label="关闭搭档管理">关闭</Button></form></div>
    <h2>{awaitingInvite ? inviteLabel : heading}</h2>
    <p id="pairing-status" role="status">{!awaitingInvite && state && (state.state === 'pending'
      ? '请和搭档核对申请编号。'
      : labels[state.state])}</p>
    {pending && <strong className="request-code">{pending.requestId.slice(0, 8)}</strong>}
    <p id="pairing-error" className="error" role="alert">{inviteRetry && inviteWarning}{error && messageOf(error)}</p>
    <PairingLink key={link} link={link} paired={state?.state === 'paired'} />
    <div className="actions">
      <Button id="invite-pairing" hidden={!state || state.state === 'paired'} className={state?.state === 'unpaired' ? undefined : 'secondary'} disabled={busy}
        onClick={() => submit({ action: 'invite' })}>
        {inviteRetry && '重试'}{inviteLabel}
      </Button>
      <Button id="approve-pairing" hidden={!pending} disabled={busy}
        onClick={() => { if (pending) submit({ action: 'approve', requestId: pending.requestId }); }}>批准配对</Button>
      <Button id="revoke-pairing" hidden={!state || state.state === 'unpaired'} disabled={busy}
        className="secondary" onClick={() => submit({ action: 'revoke' })}>
        {state?.state === 'paired' ? '撤销配对' : '撤销邀请'}
      </Button>
    </div>
  </dialog>;
}

function PairingLink({ link, paired }: { link: string; paired: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setStatus('链接已复制。');
    } catch {
      input.current?.focus();
      input.current?.select();
      setStatus('请复制已选中的链接。');
    }
  }

  return <div id="pairing-link" hidden={!link}>
    <label htmlFor="pairing-url">{paired ? '搭档固定入口' : '专属邀请链接'}</label>
    <Input id="pairing-url" ref={input} type="text" readOnly spellCheck={false} value={link} />
    <Button id="copy-pairing" onClick={() => void copy()}>{paired ? '复制固定入口' : '复制邀请链接'}</Button>
    <p id="pairing-copy-status" className="hint" role="status">{status}</p>
  </div>;
}
