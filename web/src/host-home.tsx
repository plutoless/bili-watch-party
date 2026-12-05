import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Button } from './components/ui/button';
import { Input } from './components/ui/input';
import { createRoom, hasSession, messageOf, signIn, statusOf, uuidPattern } from './host-api';
import type { ViewingRequest } from './host-api';
import { PairingDialog } from './pairing-dialog';
import { savePairingReturn, takePairingReturn } from './pairing-handoff';
import type { PairingReturn } from './pairing-handoff';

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
  const signedIn = session.data === true;

  return <>
    <header id="site-header" hidden={signedIn}><Link to="/" reloadDocument>B 站一起看</Link><span>私密观影</span></header>
    {session.data === undefined
      ? <p id="startup" role="status">{session.error?.message ?? '正在连接服务…'}</p>
      : <>
        <SignIn hidden={signedIn} onSuccess={() => queryClient.setQueryData(hostSessionKey, true)} />
        <ViewingHome hidden={!signedIn} pairingReturn={pairingReturn} openPairing={openPairing}
          onUnauthorized={() => queryClient.setQueryData(hostSessionKey, false)} />
      </>}
  </>;
}

function SignIn({ hidden, onSuccess }: { hidden: boolean; onSuccess: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const login = useMutation({ mutationFn: signIn, gcTime: 0, networkMode: 'always' });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (login.isPending) return;
    setError('');
    try {
      await login.mutateAsync(password);
      setPassword('');
      onSuccess();
    } catch (error) {
      setError(messageOf(error));
    } finally {
      login.reset();
    }
  }

  return <section id="signin" className="panel form-panel" hidden={hidden}>
    <h1>房主登录</h1>
    <form id="login-form" onSubmit={submit}>
      <label htmlFor="password">房主密码</label>
      <Input id="password" type="password" autoComplete="current-password" required
        value={password} onChange={event => setPassword(event.target.value)} />
      <p id="login-error" className="error" role="alert">{error}</p>
      <Button type="submit" disabled={login.isPending}>登录</Button>
    </form>
  </section>;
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
      <div className="viewing-banner">
        <span>一起看</span>
        <Button id="open-pairing" ref={pairingButton} variant="text" disabled={creationLocked}
          autoFocus={!hidden && pairingReturn !== null}
          onClick={() => {
            if (handingOffRoom.current) return;
            savePairingReturn({ source, error });
            setPairingOpen(true);
          }}>
          房主 · 搭档管理
        </Button>
      </div>
      <h1>新建观影</h1>
      <form id="source-form" onSubmit={submit}>
        <label htmlFor="source">粘贴 B 站视频链接</label>
        <Input id="source" type="url" inputMode="url" autoCapitalize="off" spellCheck={false}
          required maxLength={2048} placeholder="https://www.bilibili.com/video/…" readOnly={creationLocked}
          value={source} onChange={event => {
            setSource(event.target.value);
            if (draft && event.target.value.trim() !== draft.url) saveDraft(null);
          }} />
        <p id="source-error" className="error" role="alert">{error}</p>
        <Button type="submit" disabled={creationLocked}>新建观影</Button>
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
