import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createSharing, type SharingState } from '../../public/live-sharing.js';
import { useChat, type ConversationPort } from './room-chat';
import './conversation.css';

export type { ConversationPort };

function Camera({ track, label }: { track: MediaStreamTrack; label: string }) {
  const video = useRef<HTMLVideoElement>(null);
  useLayoutEffect(() => {
    const el = video.current!;
    el.srcObject = new MediaStream([track]);
    void el.play().catch(() => {});
    return () => { el.srcObject = null; };
  }, [track]);
  return <figure><video ref={video} muted playsInline autoPlay aria-label={label + '的画面'} /><figcaption>{label}</figcaption></figure>;
}

function useSharing(port: ConversationPort) {
  const [state, change] = useState<SharingState>({ pending: {}, remote: {}, status: '', error: '' });
  const control = useRef<ReturnType<typeof createSharing> | null>(null);
  useEffect(() => {
    let timer: number;
    function start() {
      const sharing = control.current = createSharing({
        load: async () => (await import('./room-rtc')).AgoraRTC,
        exchange: fields => port.exchange('live', fields), change,
      });
      void sharing.sync();
      timer = window.setInterval(() => void sharing.sync(), 700);
    }
    function stop() {
      clearInterval(timer);
      control.current?.close();
      control.current = null;
    }
    function restore(event: PageTransitionEvent) { if (event.persisted) start(); }
    start();
    window.addEventListener('pagehide', stop);
    window.addEventListener('pageshow', restore);
    return () => {
      window.removeEventListener('pagehide', stop);
      window.removeEventListener('pageshow', restore);
      stop();
    };
  }, [port]);
  return { state, toggle: (kind: 'audio' | 'video') => control.current?.toggle(kind) };
}

function Sound({ track, port }: { track?: MediaStreamTrack; port: ConversationPort }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [blocked, setBlocked] = useState(false);
  const [mix, setMix] = useState(false);
  useEffect(() => {
    const el = audio.current!;
    setBlocked(false);
    if (!track) return;
    const stream = el.srcObject = new MediaStream([track]);
    void el.play().catch(() => { if (el.srcObject === stream) setBlocked(true); });
    return () => { el.pause(); el.srcObject = null; };
  }, [track]);
  return <>
    <audio ref={audio} aria-label="搭档声音" />
    {blocked && <button onClick={() => void audio.current?.play().then(() => setBlocked(false)).catch(() => {})}>播放人声</button>}
    <button aria-expanded={mix} onClick={() => setMix(!mix)}>音量</button>
    <div className="mixer" hidden={!mix}>
      <label>电影<input type="range" min="0" max="100" defaultValue="100"
        onChange={e => port.filmVolume(e.target.valueAsNumber / 100)} /></label>
      <label>人声<input type="range" min="0" max="100" defaultValue="100"
        onChange={e => { audio.current!.volume = e.target.valueAsNumber / 100; }} /></label>
    </div>
  </>;
}

function useLayout(room: RefObject<HTMLElement | null>, viewing: boolean, full: boolean) {
  const [small, setSmall] = useState(false);
  const [closed, setClosed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [player, setPlayer] = useState<Element | null>(null);
  useLayoutEffect(() => {
    const media = matchMedia('(orientation: landscape) and (max-height: 540px)');
    const resize = () => { setSmall(media.matches); setExpanded(false); };
    const section = room.current!;
    const viewport = () => section.style.setProperty('--visible', (visualViewport?.height ?? innerHeight) + 'px');
    setPlayer(section.querySelector('.player'));
    resize();
    viewport();
    media.addEventListener('change', resize);
    visualViewport?.addEventListener('resize', viewport);
    return () => {
      media.removeEventListener('change', resize);
      visualViewport?.removeEventListener('resize', viewport);
    };
  }, [room]);
  useLayoutEffect(() => { setExpanded(false); }, [full]);
  const compact = (small || full) && viewing;
  const open = compact ? expanded : !closed || !viewing;
  return { open, player, toggle: () => compact ? setExpanded(!expanded) : setClosed(!closed) };
}

export function Conversation({ room, full, port, role, viewing }: {
  room: RefObject<HTMLElement | null>; full: boolean; port: ConversationPort; role: 'host' | 'guest'; viewing: boolean }) {
  const { state, toggle } = useSharing(port);
  const chat = useChat(port);
  const layout = useLayout(room, viewing, full);
  const [draft, setDraft] = useState('');
  const log = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const follow = useRef(true);
  const peer = role === 'host' ? '搭档' : '房主';
  const { open } = layout;
  const latest = chat.messages.at(-1)?.id;
  const { setUnread } = chat;
  useLayoutEffect(() => {
    if (!open) return;
    setUnread(false);
    const el = log.current!;
    if (follow.current) el.scrollTop = el.scrollHeight;
  }, [open, latest, setUnread]);
  function submit() {
    if (composing.current || !draft.trim()) return;
    follow.current = true;
    void chat.send({ text: draft.trim(), clientId: crypto.randomUUID() });
    setDraft('');
  }
  const line = (m: typeof chat.messages[number]) => <p key={m.id} className={m.role === role ? 'mine' : 'theirs'}>
    <b>{m.role === role ? '我' : peer}</b><span>{m.text}</span></p>;
  return <aside className={'conversation' + (open ? '' : ' chat-folded') + (state.video || state.remote.video ? '' : ' no-video')} aria-label="房间聊天">
    {(state.remote.video || state.video) && <div className="cameras">
      {state.remote.video && <Camera key="partner" track={state.remote.video} label={peer} />}
      {state.video && <Camera key="self" track={state.video} label="我" />}
    </div>}
    <div className="chat-tools">
      {(['audio','video'] as const).map(kind => {
        const label = kind === 'audio' ? '麦克风' : '镜头';
        return <button key={kind} aria-pressed={Boolean(state[kind])} onClick={() => void toggle(kind)}>
          {state.pending[kind] ? '取消' : state[kind] ? '关' : '开'}{label}</button>;
      })}
      <Sound track={state.remote.audio} port={port} />
      {viewing && <button aria-expanded={open} className="chat-switch" onClick={layout.toggle}>
        {open ? '收起聊天' : '聊天'}{!open && chat.unread && <i aria-label="有新消息" />}</button>}
      {(state.error || state.status || state.remote.audio) && <small role="status">
        {state.error || (state.remote.audio ? peer + '已开麦' : state.status)}</small>}
    </div>
    <div className="chat-body" hidden={!open}>
      <header>房间聊天 <small>{chat.offline ? '正在重连…' : '散场后清空'}</small></header>
      <div className="chat-log" ref={log} role="log" onScroll={e => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 30;
      }}>
        {chat.older && <button onClick={async () => {
          const el = log.current!;
          const previous = el.scrollHeight;
          await chat.previous();
          requestAnimationFrame(() => { el.scrollTop += el.scrollHeight - previous; });
        }}>查看更早的消息</button>}
        {!chat.messages.length && !chat.failed.length && <div className="chat-empty">发条消息吧，搭档回来也能看到。</div>}
        {chat.messages.map(line)}
        {chat.failed.map(m => <p key={m.clientId}><span>{m.text}</span>
          <button onClick={() => void chat.send(m)}>发送失败，重试</button></p>)}
      </div>
      <form onSubmit={e => { e.preventDefault(); submit(); }}>
        <input aria-label="房间消息" autoComplete="off" enterKeyHint="send" maxLength={500} placeholder="说点什么…" value={draft}
          onChange={e => setDraft(e.target.value)} onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }} onKeyDown={e => {
            e.stopPropagation();
            if (e.key === 'Enter' && (e.nativeEvent.isComposing || composing.current || e.keyCode === 229)) e.preventDefault();
          }} />
        <button disabled={!draft.trim()}>发送</button>
      </form>
    </div>
    {!open && layout.player && chat.recent.length > 0 && createPortal(
      <div className="live-lines" key={latest}>{chat.recent.map(line)}</div>, layout.player)}
  </aside>;
}
