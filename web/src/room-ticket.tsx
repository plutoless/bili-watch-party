import { useEffect, useRef, useState } from 'react';
import { DeviceIcon } from './device-icon';
import { FilmTitle } from './film-title';
import { Avatar, Companions } from './companions';
import { formatRoomTime } from '../../public/app.js';
import { WatchHeader } from './watch-header';
import type { RoomView } from './room-presentation';

type Active = Extract<RoomView, { actions: object }>;
type Pass = 'viewing' | 'management';

function Lock() {
  return <svg className="lock" aria-hidden="true" viewBox="0 0 24 24">
    <path d="M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3m-4 4v3" />
  </svg>;
}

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
  const saved = !pass ? view.savedPosition : undefined;
  const duration = view.duration !== undefined ? formatRoomTime(view.duration) : undefined;
  const detail = [part, pass && duration].filter(Boolean).join(' · ');
  return <article className={pass ? 'film-card pass' : 'film-card stub'} aria-label={pass ? '入场券' : '本场影片'}>
    {pass && <div className="pass-kind">
      <b>{privatePass && <Lock />}{privatePass ? '房主管理票' : '搭档观看票'}</b><small>{privatePass ? '01 房主席' : '02 搭档席'}</small>
    </div>}
    <Cover key={view.coverUrl} url={view.coverUrl} />
    <div className="ticket-info">
      <FilmTitle id={pass ? undefined : 'title'} title={view.title} />
      {(detail || view.sourceQuality) && <small id={pass ? undefined : 'source-detail'}>
        {detail}{detail && view.sourceQuality && ' · '}{view.sourceQuality && <span>{view.sourceQuality}</span>}
      </small>}
      {saved !== undefined && <div className="bookmark">
        <span>{view.interrupted ? (saved === 0 ? '从片头开始' : '续播起点') : '上次看到'} <b>{formatRoomTime(saved)}</b></span>
        {duration && <span>{duration}</span>}
        {view.duration !== undefined && view.duration > 0 &&
          <progress aria-label="已保存的进度" value={saved} max={view.duration} />}
      </div>}
    </div>
    {pass ? <i className="barcode" aria-hidden="true" /> :
      saved === undefined && duration && <aside>{duration}</aside>}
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
  return <dialog className={'ticket-dialog lobby ' + (privatePass ? 'private-pass' : 'lilac')} ref={dialog}
    onClose={event => { if (event.target === event.currentTarget) onClose(); }} aria-labelledby="pass-heading">
    <WatchHeader><span className="identity"><Avatar seat="host" />房主</span></WatchHeader>
    <div className="composition">
      <div className="intro"><h1 id="pass-heading">{result === 'manual' ? '长按复制吧。' : result === 'copied' ? '票准备好了！' : privatePass ? '这张自己留' : '一起看这部？'}</h1></div>
      <div className="pass-art"><Companions scene={privatePass ? 'key' : 'ticket'} /><Ticket view={view} pass={pass} /></div>
      <div className="panel">
        <p>{privatePass ? '用管理链接回来续播或管理房间。请只留给自己。' : '只有一个搭档席位，把这张票发给想邀请的人。'}</p>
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
  const invite = view.popcorn && view.presence?.guest ? '观看链接' : '邀请搭档';
  return <>
    <button className="room-tool" title={invite} aria-label={invite} onClick={() => setPass('viewing')}>
      <DeviceIcon name="invite" />{invite}
    </button>
    <button className="room-tool" title="保存管理链接" aria-label="保存管理链接" onClick={() => setPass('management')}>
      <Lock />管理链接
    </button>
    {pass && <TicketDialog view={view} pass={pass} onClose={() => setPass(undefined)} />}
  </>;
}
