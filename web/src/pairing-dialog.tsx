import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { Ref } from 'react';
import { Button } from './components/ui/button';
import { Input } from './components/ui/input';
import { messageOf, statusOf } from './host-api';
import { getPairing, managePairing } from './pairing-api';
import type { PairingAction } from './pairing-api';

const pairingKey = ['host-pairing'] as const;
const actionKey = ['manage-pairing'] as const;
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
  const action = useMutation({
    mutationKey: actionKey,
    async mutationFn(change: PairingAction) {
      // A poll started before this action must not overwrite the new server state.
      await client.cancelQueries({ queryKey: pairingKey });
      return managePairing(change);
    },
    onSuccess: next => { client.setQueryData(pairingKey, next); },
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
  const actionError = pairing.dataUpdatedAt <= action.submittedAt ? action.error : null;
  const error = actionError ?? pairing.error;

  useEffect(() => {
    if (!open || statusOf(error) !== 401) return;
    action.reset();
    onUnauthorized();
    client.removeQueries({ queryKey: pairingKey });
  }, [action, client, error, onUnauthorized, open]);

  function submit(change: PairingAction) {
    if (client.isMutating({ mutationKey: actionKey })) return;
    action.mutate(change);
  }

  const pendingAction = action.isPending ? action.variables?.action : null;
  const state = pairing.data;
  const pending = state?.state === 'pending' ? state : null;
  const link = state?.state === 'invited' ? location.origin + '/pair#' + state.token
    : state?.state === 'paired' ? location.origin + '/pair' : '';

  return <dialog id="pairing-tools" ref={dialog} aria-labelledby="pairing-title" onClose={() => {
    void client.cancelQueries({ queryKey: pairingKey });
    onClose();
  }}>
    <form method="dialog"><Button variant="text" type="submit" aria-label="关闭搭档管理">关闭</Button></form>
    <h2 id="pairing-title">搭档管理</h2>
    <p id="pairing-status" role="status">{state && (state.state === 'pending'
      ? '申请编号 ' + state.requestId.slice(0, 8) + '，请核对后批准。'
      : labels[state.state])}</p>
    <p id="pairing-error" className="error" role="alert">{error ? messageOf(error) : ''}</p>
    <PairingLink key={link} link={link} />
    <div className="actions">
      <Button id="invite-pairing" hidden={!state || state.state === 'paired'} disabled={pendingAction === 'invite'}
        onClick={() => submit({ action: 'invite' })}>
        {state?.state === 'unpaired' ? '生成配对邀请' : '更换配对邀请'}
      </Button>
      <Button id="approve-pairing" hidden={!pending} disabled={pendingAction === 'approve'}
        onClick={() => { if (pending) submit({ action: 'approve', requestId: pending.requestId }); }}>批准配对</Button>
      <Button id="revoke-pairing" hidden={!state || state.state === 'unpaired'} disabled={pendingAction === 'revoke'}
        className="secondary" onClick={() => submit({ action: 'revoke' })}>
        {state?.state === 'paired' ? '撤销配对' : '撤销邀请'}
      </Button>
    </div>
  </dialog>;
}

function PairingLink({ link }: { link: string }) {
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
    <label htmlFor="pairing-url">搭档链接</label>
    <Input id="pairing-url" ref={input} type="text" readOnly spellCheck={false} value={link} />
    <Button id="copy-pairing" onClick={() => void copy()}>复制链接</Button>
    <p id="pairing-copy-status" className="hint" role="status">{status}</p>
  </div>;
}
