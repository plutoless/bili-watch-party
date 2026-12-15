import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Button } from './components/ui/button';
import { Input } from './components/ui/input';
import { createRoom, hasSession, messageOf, statusOf, uuidPattern } from './host-api';
import type { ViewingRequest } from './host-api';
import { PairingDialog } from './pairing-dialog';
import { savePairingReturn, takePairingReturn } from './pairing-handoff';
import type { PairingReturn } from './pairing-handoff';

import { WatchHeader } from './watch-header';
import { getPairing } from './pairing-api';

const hostSessionKey = ['host-session'] as const;
const draftKey = 'watch-party-create';

function readDraft(): ViewingRequest | null {
  try {
    const draft: { url?: unknown; requestId?: unknown } | null = JSON.parse(sessionStorage.getItem(draftKey) ?? 'null');
    if (typeof draft?.url === 'string') {
      return { url: draft.url, requestId: typeof draft.requestId === 'string' ? draft.requestId : '' };
    }
  } catch {
    // Keep the forms usable when storage is blocked or the stored draft is invalid.
  }
  return null;
}

export function HostHome({ pairingReturn, openPairing }: { pairingReturn: PairingReturn | null; openPairing: boolean }) {
  const queryClient = useQueryClient();
  const session = useQuery({
    queryKey: hostSessionKey,
    queryFn: ({ signal }) => hasSession(signal),
    retry: false,
    refetchInterval: query => query.state.status === 'error' ? 2_000 : false,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    networkMode: 'always',
  });
  useEffect(() => {
    async function enroll() {
      if (location.hash.startsWith('#host-enrollment=')) {
        await queryClient.cancelQueries({ queryKey: hostSessionKey });
        await queryClient.invalidateQueries({ queryKey: hostSessionKey });
      }
    }
    window.addEventListener('hashchange', enroll);
    return () => window.removeEventListener('hashchange', enroll);
  }, [queryClient]);
  const signedIn = session.data === true;

  return <>
    {!signedIn && <WatchHeader>房主</WatchHeader>}
    {session.data === undefined
      ? <section className="entry-block"><p className="kicker">房主入口</p><h1>正在连接…</h1><p id="startup" role="status">{session.error?.message ?? '正在检查这部手机的房主身份。'}</p></section>
      : <>
        <section id="signin" className="entry-block" hidden={signedIn}>
          <p className="kicker">房主入口</p><h1>授权此浏览器</h1><p>请向管理员索取新的房主授权链接，并在此浏览器中打开。</p>
        </section>
        <ViewingHome hidden={!signedIn} pairingReturn={pairingReturn} openPairing={openPairing}
          onUnauthorized={() => queryClient.setQueryData(hostSessionKey, false)} />
      </>}
  </>;
}

function ViewingHome({ hidden, pairingReturn, openPairing, onUnauthorized }: {
  hidden: boolean; pairingReturn: PairingReturn | null; openPairing: boolean; onUnauthorized: () => void;
}) {
  const navigate = useNavigate();
  const [draft, setDraft] = useState(readDraft);
  const [source, setSource] = useState(pairingReturn?.source ?? draft?.url ?? '');
  const [error, setError] = useState(pairingReturn?.error ?? '');
  const creation = useMutation({ mutationFn: createRoom, networkMode: 'always' });
  const handingOffRoom = useRef(false);
  const creationLocked = creation.isPending || creation.isSuccess;
  const dialog = useRef<HTMLDialogElement>(null);
  const pairingButton = useRef<HTMLButtonElement>(null);
  const [pairingOpen, setPairingOpen] = useState(openPairing);

  const pairing = useQuery({
    queryKey: ['host-pairing'], queryFn: ({ signal }) => getPairing(signal),
    enabled: !hidden && !pairingOpen, retry: false,
    select: result => result.state,
  });

  useEffect(() => {
    if (pairingOpen && !hidden) dialog.current?.showModal();
  }, [hidden, pairingOpen]);

  useEffect(() => {
    function restoreHome(event: PageTransitionEvent) {
      if (event.persisted) dialog.current?.close();
    }
    window.addEventListener('pageshow', restoreHome);
    return () => window.removeEventListener('pageshow', restoreHome);
  }, []);

  function saveDraft(next: ViewingRequest | null) {
    setDraft(next);
    try {
      if (next) sessionStorage.setItem(draftKey, JSON.stringify(next));
      else sessionStorage.removeItem(draftKey);
    } catch {
      // Retain retry state in this page if storage is blocked.
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (handingOffRoom.current) return;
    setError('');
    const url = source.trim();
    const next = draft?.url === url && uuidPattern.test(draft.requestId)
      ? draft : { url, requestId: crypto.randomUUID() };
    // Keep the homepage in place from submission through successful document navigation.
    handingOffRoom.current = true;
    saveDraft(next);
    let roomId: string;
    try {
      roomId = await creation.mutateAsync(next);
    } catch (error) {
      handingOffRoom.current = false;
      const status = statusOf(error);
      if (status === 400 || status === 409) saveDraft(null);
      if (status === 401) onUnauthorized();
      else if (status === 404 || status === 405) {
        setError('当前服务器版本不支持搭档观影。链接已保留，请在服务恢复后重试。');
      } else setError(messageOf(error));
      return;
    }
    saveDraft(null);
    setSource('');
    function restoreForm(event: PageTransitionEvent) {
      if (!event.persisted) return;
      window.removeEventListener('pageshow', restoreForm);
      handingOffRoom.current = false;
      creation.reset();
    }
    window.addEventListener('pageshow', restoreForm);
    void navigate({ href: '/rooms/' + roomId, reloadDocument: true });
  }

  return <section id="home" hidden={hidden}>
    <section className="panel form-panel viewing-home">
      <WatchHeader>
        <Button id="open-pairing" ref={pairingButton} variant="text" disabled={creationLocked}
          aria-label="房主 · 搭档管理" autoFocus={!hidden && pairingReturn !== null}
          onClick={() => {
            if (handingOffRoom.current) return;
            savePairingReturn({ source, error });
            setPairingOpen(true);
          }}>
          搭档管理
        </Button>
      </WatchHeader>
      <h1 className="home-question">今天<br />看什么<span>？</span></h1>
      <form id="source-form" onSubmit={submit}>
        <label htmlFor="source">粘贴 B 站视频链接</label>
        <div className="source-row"><Input id="source" aria-describedby="source-error" aria-invalid={Boolean(error)} type="url" inputMode="url" autoCapitalize="off" spellCheck={false}
          required maxLength={2048} placeholder="粘贴视频链接" readOnly={creationLocked}
          value={source} onChange={event => {
            setSource(event.target.value);
            if (draft && event.target.value.trim() !== draft.url) saveDraft(null);
          }} />
        <Button type="submit" aria-label="新建观影" disabled={creationLocked}>{creationLocked ? '···' : '↗'}</Button></div>
        <p id="source-error" className="error" role="alert">{error}</p>
        <p role="status" className="hint">{creationLocked ? '正在创建房间…' : ''}</p>
        {pairing.data === 'paired' && <p className="paired-note"><i className="dot on" />已与搭档配对</p>}
      </form>
    </section>
    <PairingDialog dialog={dialog} open={pairingOpen && !hidden}
      onClose={() => {
        setPairingOpen(false);
        takePairingReturn();
        if (!hidden) pairingButton.current?.focus();
      }}
      onUnauthorized={() => {
        dialog.current?.close();
        setPairingOpen(false);
        onUnauthorized();
      }} />
  </section>;
}
