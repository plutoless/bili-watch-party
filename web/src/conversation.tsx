import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createSharing, type SharingState } from '../../public/live-sharing.js';
import { useChat, type ConversationPort } from './room-chat';
import { DeviceIcon } from './device-icon';
import { MicrophoneLevel } from './microphone-level';
import { Avatar } from './companions';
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

function Sound({ track, port, dock }: {
  track?: MediaStreamTrack; port: ConversationPort; dock: HTMLDivElement | null;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const [blocked, setBlocked] = useState(false);
  const [mix, setMix] = useState(false);
  const [film, setFilm] = useState(100);
  const [voice, setVoice] = useState(100);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!mix) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !panel.current?.contains(event.target) && !trigger.current?.contains(event.target)) setMix(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setMix(false);
        trigger.current?.focus();
      }
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [mix]);
  useEffect(() => {
    const el = audio.current!;
    setBlocked(false);
    if (!track) return;
    const stream = el.srcObject = new MediaStream([track]);
    void el.play().catch(() => { if (el.srcObject === stream) setBlocked(true); });
    return () => { el.pause(); el.srcObject = null; };
  }, [track]);
  const sliders = <div className="mixer" ref={panel} hidden={!mix}>
    <label>电影<input type="range" min="0" max="100" value={film} onChange={e => {
      setFilm(e.target.valueAsNumber);
      port.filmVolume(e.target.valueAsNumber / 100);
    }} /></label>
    <label>人声<input type="range" min="0" max="100" value={voice} onChange={e => {
      setVoice(e.target.valueAsNumber);
      audio.current!.volume = e.target.valueAsNumber / 100;
    }} /></label>
  </div>;
  return <>
    <audio ref={audio} aria-label="搭档声音" />
    {blocked && <button className="play-voice" onClick={() => void audio.current?.play().then(() => setBlocked(false)).catch(() => {})}>播放人声</button>}
    <button ref={trigger} className="volume" aria-expanded={mix} title="音量" aria-label="音量" onClick={() => setMix(!mix)}>
      <DeviceIcon name="volume" />
    </button>
    {dock ? createPortal(sliders, dock) : sliders}
  </>;
}

function useLayout(room: RefObject<HTMLElement | null>, viewing: boolean, full: boolean) {
  const [portrait, setPortrait] = useState(false);
  const [shortLandscape, setShortLandscape] = useState(false);
  const [closed, setClosed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [player, setPlayer] = useState<Element | null>(null);
  useLayoutEffect(() => {
    const media = matchMedia('(orientation: landscape) and (max-height: 540px)');
    const upright = matchMedia('(orientation: portrait)');
    const resize = () => {
      setShortLandscape(media.matches);
      setPortrait(upright.matches);
      setExpanded(false);
    };
    const section = room.current!;
    const viewport = () => section.style.setProperty('--visible', (visualViewport?.height ?? innerHeight) + 'px');
    setPlayer(section.querySelector('.player'));
    resize();
    viewport();
    media.addEventListener('change', resize);
    upright.addEventListener('change', resize);
    visualViewport?.addEventListener('resize', viewport);
    return () => {
      media.removeEventListener('change', resize);
      upright.removeEventListener('change', resize);
      visualViewport?.removeEventListener('resize', viewport);
    };
  }, [room]);
  useLayoutEffect(() => { setExpanded(false); }, [full]);
  const persistent = portrait || shortLandscape || !viewing;
  const open = persistent || (full ? expanded : !closed);
  return { open, player, persistent, shortLandscape, toggle: () => full ? setExpanded(!expanded) : setClosed(!closed) };
}

export function Conversation({ room, full, port, role, viewing }: {
  room: RefObject<HTMLElement | null>; full: boolean; port: ConversationPort; role: 'host' | 'guest'; viewing: boolean }) {
  const { state, toggle } = useSharing(port);
  const chat = useChat(port);
  const layout = useLayout(room, viewing, full);
  const [dock, setDock] = useState<HTMLDivElement | null>(null);
  const [draft, setDraft] = useState('');
  const log = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const follow = useRef(true);
  const peer = role === 'host' ? '搭档' : '房主';
  const { open } = layout;
  const pending = state.pending.audio ? '正在申请麦克风权限' : state.pending.video ? '正在申请镜头权限' : '';
  const latest = chat.messages.at(-1)?.id;
  const { setUnread } = chat;
  useLayoutEffect(() => {
    if (!open) return;
    setUnread(false);
    const el = log.current!;
    const scroll = () => { if (follow.current) el.scrollTop = el.scrollHeight; };
    scroll();
    const observer = new ResizeObserver(scroll);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, latest, setUnread]);
  function submit() {
    if (composing.current || !draft.trim()) return;
    follow.current = true;
    void chat.send({ text: draft.trim(), clientId: crypto.randomUUID() });
    setDraft('');
  }
  const line = (m: typeof chat.messages[number], compact = false) => <p key={m.id} className={m.role === role ? 'mine' : 'theirs'}>
    {!compact && <Avatar seat={m.role} />}<b>{m.role === role ? '我' : peer}</b><span>{m.text}</span></p>;
  const feedback = <>
    {(state.error || pending) && <p className="device-alert" role="status">{state.error || pending}</p>}
    {state.status && <small role="status">{state.status}</small>}
  </>;
  return <>
    <div className="chat-tools" role="group" aria-label="音视频控制">
      {(['audio','video'] as const).map(kind => {
        const label = kind === 'audio' ? '麦克风' : '镜头';
        const action = (state.pending[kind] ? '取消' : state[kind] ? '关' : '开') + label;
        return <button key={kind} className={kind} aria-busy={Boolean(state.pending[kind])} aria-pressed={Boolean(state[kind])} aria-label={action}
          title={action} onClick={() => void toggle(kind)}>
          {kind === 'audio' && state.audio ? <MicrophoneLevel track={state.audio} /> :
            <DeviceIcon name={kind} off={!state[kind]} />}
          <span className="device-label">{action}</span>
        </button>;
      })}
      <Sound track={state.remote.audio} port={port} dock={layout.shortLandscape ? dock : null} />
      {viewing && !open && <button aria-expanded={false} aria-label="聊天" title="聊天" className="chat-switch" onClick={layout.toggle}>
        <DeviceIcon name="chat" />{chat.unread && <i aria-label="有新消息" />}</button>}
      {!layout.shortLandscape && feedback}
    </div>
    <aside className={'conversation' + (open ? '' : ' chat-folded') + (state.video || state.remote.video ? '' : ' no-video')} aria-label="房间聊天">
      {(state.remote.video || state.video) && <div className="cameras">
        {state.remote.video && <Camera key="partner" track={state.remote.video} label={peer} />}
        {state.video && <Camera key="self" track={state.video} label="我" />}
      </div>}
      <div className="chat-body" hidden={!open}>
        <header><DeviceIcon name="chat" />房间聊天 {chat.offline && <small role="status">正在重连…</small>}
          {!layout.persistent && open && <button className="chat-switch" aria-label="收起聊天" title="收起聊天" aria-expanded onClick={layout.toggle}>
            <DeviceIcon name="collapse" /></button>}
        </header>
        {layout.shortLandscape && feedback}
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
          {chat.messages.map(m => line(m))}
          {chat.failed.map(m => <p key={m.clientId}><span>{m.text}</span>
            <button onClick={() => void chat.send(m)}>发送失败，重试</button></p>)}
        </div>
        {layout.shortLandscape && <div className="volume-dock" ref={setDock} />}
        <form onSubmit={e => { e.preventDefault(); submit(); }}>
          <input aria-label="房间消息" autoComplete="off" enterKeyHint="send" maxLength={500} placeholder="说点什么…" value={draft}
            onChange={e => setDraft(e.target.value)} onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }} onKeyDown={e => {
              e.stopPropagation();
              if (e.key === 'Enter' && (e.nativeEvent.isComposing || composing.current || e.keyCode === 229)) e.preventDefault();
            }} />
          <button aria-label="发送" disabled={!draft.trim()}><DeviceIcon name="send" /></button>
        </form>
      </div>
      {!open && layout.player && chat.recent.length > 0 && createPortal(
        <div className="live-lines">{chat.recent.map(m => line(m, true))}</div>, layout.player)}
    </aside>
  </>;
}
