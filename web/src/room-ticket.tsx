import { useEffect, useRef, useState } from 'react';
import { Companions } from './companions';
import { formatRoomTime } from '../../public/app.js';
import { WatchHeader } from './watch-header';
import type { RoomView } from './room-presentation';

type Active = Extract<RoomView, { actions: object }>;
type Pass = 'viewing' | 'management';

function Cover({ url }: { url?: string }) {
  const [loaded, setLoaded] = useState(false);
  return <div className="cover">
    {url && <img alt="" src={url} referrerPolicy="no-referrer" className={loaded ? 'loaded' : ''}
      onLoad={() => setLoaded(true)} onError={() => setLoaded(false)} />}
  </div>;
}

export function Ticket({ view, pass }: { view: Active; pass?: Pass }) {
  const part = [view.part && 'P' + view.part, view.detail].filter(Boolean).join(' · ');
  const privatePass = pass === 'management';
  return <article className={pass ? 'ticket pass' : 'ticket stub'} aria-label={pass ? '入场券' : '本场影片'}>
    <Cover key={view.coverUrl} url={view.coverUrl} />
    <div className="ticket-info">
      {pass && <b>{privatePass ? '🔒 房主管理链接' : '🎟 搭档观看链接'}</b>}
      <strong id={pass ? undefined : 'title'}>{view.title}</strong>
      {part && <small id={pass ? undefined : 'source-detail'}>{part}</small>}
    </div>
    {pass ? <i className="barcode" aria-hidden="true" /> : <aside>
      {view.duration !== undefined && <b>{formatRoomTime(view.duration)}</b>}
      <small>{view.sourceQuality ?? '画质待确认'}</small>
    </aside>}
  </article>;
}

function TicketDialog({ view, pass, onClose }: { view: Active; pass: Pass; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const manual = useRef<HTMLInputElement>(null);
  const [result, setResult] = useState<'copied' | 'manual'>();
  const privatePass = pass === 'management';
  const label = privatePass ? '管理链接' : '观看链接';
  const link = privatePass ? location.origin + location.pathname + location.hash : new URL(view.viewingLink!, location.origin).href;
  useEffect(() => { dialog.current?.showModal(); }, []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setResult('copied');
    } catch {
      setResult('manual');
    }
  }
  return <dialog className={'ticket-dialog lobby ' + (privatePass ? 'peach' : 'lilac')} ref={dialog} onClose={onClose} aria-labelledby="pass-heading">
    <WatchHeader><span>房主</span></WatchHeader>
    <div className="composition">
      <div className="intro"><h1 id="pass-heading">{result === 'manual' ? '长按复制吧。' : result === 'copied' ? '票准备好了！' : privatePass ? '这张自己留。' : '一起看这部？'}</h1></div>
      <div className="pass-art"><Companions presence={{ host: true }} /><Ticket view={view} pass={pass} /></div>
      <div className="panel">
        <p>{privatePass ? '用它回来管理房间、续播。请别把它发给搭档。' : '只有一个搭档席位，把这张票发给想邀请的人。'}</p>
        <p role="status">{result === 'copied' ? label + '已复制' : result === 'manual' ? '请手动复制' + label : ''}</p>
        {result === 'manual' ? <><input className="manual-link" aria-label={label} ref={manual} value={link} readOnly onFocus={e => e.target.select()} />
          <button className="primary" onClick={() => { manual.current?.focus(); manual.current?.select(); }}>选中{label}</button></> :
          <button className="primary" onClick={() => void copy()}>复制{label} →</button>}
        <button className="secondary" onClick={() => dialog.current?.close()}>回到房间</button>
      </div>
    </div>
  </dialog>;
}

export function RoomLinks({ view }: { view: Active }) {
  const [pass, setPass] = useState<Pass>();
  if (view.role !== 'host' || !view.viewingLink) return null;
  return <>
    <div className="room-links">
      <button onClick={() => setPass('viewing')}>邀请搭档</button>
      <button onClick={() => setPass('management')}>保存管理链接</button>
    </div>
    {pass && <TicketDialog view={view} pass={pass} onClose={() => setPass(undefined)} />}
  </>;
}
