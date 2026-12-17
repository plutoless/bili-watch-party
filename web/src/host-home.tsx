import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Button } from './components/ui/button';
import { Input } from './components/ui/input';
import { createRoom, messageOf, statusOf, uuidPattern } from './host-api';
import type { ViewingRequest } from './host-api';
import { WatchHeader } from './watch-header';

import { Companions } from './companions';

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

export function HostHome() {
  const [draft, setDraft] = useState(readDraft);
  const [source, setSource] = useState(draft?.url ?? '');
  const [invalid, setInvalid] = useState(false);
  const [error, setError] = useState('');
  const creation = useMutation({ mutationFn: createRoom, networkMode: 'always' });
  const handingOffRoom = useRef(false);
  const creationLocked = creation.isPending || creation.isSuccess;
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
    setInvalid(false);
    setError('');
    const url = source.trim();
    const next = draft?.url === url && uuidPattern.test(draft.requestId)
      ? draft : { url, requestId: crypto.randomUUID() };
    // Keep the homepage in place from submission through successful document navigation.
    handingOffRoom.current = true;
    saveDraft(next);
    let managementLink: string;
    try {
      managementLink = await creation.mutateAsync(next);
    } catch (error) {
      handingOffRoom.current = false;
      const status = statusOf(error);
      setInvalid(status === 400);
      if (status === 400 || status === 409) saveDraft(null);
      if (status === 404 || status === 405) {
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
    location.assign(managementLink);
  }

  return <section id="home" className="lobby home">
    <WatchHeader />
    <div className="composition">
      <div className="intro"><h1>{creationLocked ? '正在开房间…' : error ? invalid ? '再看下链接？' : '没连上服务。' : <>坐一起，<br />看个片<em>！</em></>}</h1></div>
      <Companions hero mood={error ? 'puzzled' : 'awake'} />
      <form id="source-form" className="panel" onSubmit={submit}>
        <label className="sr-only" htmlFor="source">粘贴 B 站视频链接</label>
        <div className="source-row"><span aria-hidden="true">↗</span>
          <Input id="source" aria-describedby="source-error" aria-invalid={Boolean(error)} type="url" inputMode="url" autoCapitalize="off" spellCheck={false}
            required maxLength={2048} placeholder="粘贴 B 站视频链接" readOnly={creationLocked}
            onInvalid={() => { setInvalid(true); setError('请粘贴完整的 B 站视频链接。'); }}
            value={source} onChange={event => {
              setSource(event.target.value);
              setError('');
              if (draft && event.target.value.trim() !== draft.url) saveDraft(null);
            }} />
          <Button type="submit" aria-label="新建观影" disabled={creationLocked}>{creationLocked ? '建房中…' : '开个房间 →'}</Button></div>
        <p id="source-error" className="error" role="alert">{error}</p>
        <p role="status" className="hint">{creationLocked ? '链接已收到，正在给你们留座。' : '粘贴一条 B 站视频链接，邀请搭档一起看。'}</p>
      </form>
    </div>
  </section>;
}
