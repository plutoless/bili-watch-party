import { useCallback, useEffect, useRef, useState } from 'react';
import hostArt from './art/host.webp';
import guestArt from './art/guest.webp';
import './popcorn.css';

type Lane = 0 | 1;
type Wave = { at: number; items: { lane: Lane; kind: 'gold' | 'corn' | 'burn' }[] };
type Board = {
  turn: string;
  revision: number;
  phase: 'idle' | 'playing' | 'finished';
  lanes: (Lane | null)[];
  roundMs: number;
  previous?: { points: number; pairs: number };
  elapsed?: number;
  points?: number;
  pairs?: number;
  last?: { at: number; scores: number[]; pair: boolean };
  waves?: Wave[];
};
export type PopcornPort = {
  attempt: number;
  board: Board;
  play: (input: { attempt: number; turn: string; lane?: Lane }, signal: AbortSignal) => Promise<Board>;
};

function useRound({ attempt, board, play }: PopcornPort) {
  const [collapsed, setCollapsed] = useState(() =>
    window.matchMedia('(orientation: portrait) and (max-width: 760px)').matches);
  const [response, setResponse] = useState<Board>();
  const [pending, setPending] = useState<{ turn: string; lane: Lane }>();
  const [offline, setOffline] = useState(false);
  const move = useRef<(lane: Lane) => void>(() => {});
  // Both normal Room updates and game replies can deliver a newer snapshot.
  const current = response && response.revision > board.revision ? response : board;
  const { turn, phase } = current;

  const request = useCallback(async (signal: AbortSignal, lane?: Lane) => {
    try {
      const result = await play({ attempt, turn, lane }, signal);
      if (signal.aborted) return;
      setResponse(prev => prev && prev.revision > result.revision ? prev : result);
      setOffline(false);
    } catch {
      if (!signal.aborted) setOffline(true);
    }
  }, [attempt, turn, play]);

  useEffect(() => {
    if (collapsed) return;
    let input: AbortController | undefined;
    let queued: Lane | undefined;

    async function send() {
      if (input || queued === undefined || document.hidden) return;
      const lane = queued;
      queued = undefined;
      const controller = new AbortController();
      input = controller;
      await request(controller.signal, lane);
      if (controller.signal.aborted) return;
      input = undefined;
      if (queued === undefined) setPending(undefined);
      else void send();
    }

    move.current = lane => {
      if (document.hidden) return;
      queued = lane;
      setPending({ turn, lane });
      void send();
    };
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.ctrlKey ||
          event.metaKey || event.shiftKey || document.querySelector('dialog[open]') ||
          (event.target instanceof HTMLElement &&
            event.target.closest('input, textarea, select, [contenteditable], video, [role="slider"], .room-actions'))) return;
      const key = event.key.toLowerCase();
      if (!['arrowleft', 'arrowright', 'a', 'd'].includes(key)) return;
      event.preventDefault();
      move.current(key === 'arrowleft' || key === 'a' ? 0 : 1);
    }
    function cancel() {
      if (!document.hidden) return;
      input?.abort();
      input = undefined;
      queued = undefined;
      setPending(undefined);
    }
    window.addEventListener('keydown', key);
    document.addEventListener('visibilitychange', cancel);
    return () => {
      input?.abort();
      window.removeEventListener('keydown', key);
      document.removeEventListener('visibilitychange', cancel);
    };
  }, [request, turn, collapsed]);

  useEffect(() => {
    if (collapsed || phase !== 'playing') return;
    let timer: ReturnType<typeof setTimeout>;
    let reading: AbortController | undefined;
    async function sync() {
      const controller = new AbortController();
      reading = controller;
      await request(controller.signal);
      if (!controller.signal.aborted) timer = setTimeout(sync, 250);
    }
    function stop() {
      clearTimeout(timer);
      reading?.abort();
    }
    function visibility() {
      stop();
      if (!document.hidden) void sync();
    }
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [request, phase, collapsed]);

  function collapse(value: boolean) {
    setPending(undefined);
    setCollapsed(value);
  }
  return { current, move, offline, collapsed, collapse, local: pending?.turn === turn ? pending.lane : undefined };
}

function Kernel({ kind }: { kind: string }) {
  return <svg viewBox="0 0 48 48" className={'kernel ' + kind} aria-hidden="true">
    {kind === 'gold' ? <>
      <path d="M24 3Q26 3 31 15L44 17Q48 18 37 29L39 42Q38 45 24 38Q9 46 9 41L11 29Q-2 17 5 16L17 15Q22 2 24 3Z" fill="#ffcc39" stroke="#8b4b26" strokeWidth="3"/>
      <path d="m15 21 5-1 4-7" fill="none" stroke="#fff9c0" strokeLinecap="round" strokeWidth="3"/>
      <path d="M21 26v2m7-2v2" stroke="#714025" strokeWidth="3" strokeLinecap="round"/>
    </> : <>
      <path fill={kind === 'burn' ? '#4b3644' : '#fff1bb'} stroke={kind === 'burn' ? '#ff9576' : '#542f36'} strokeWidth="3" d="M11 24C0 14 12 3 21 9C26-1 42 6 38 17C50 22 44 36 35 35C33 48 18 45 16 38C3 41 1 27 11 24Z"/>
      <path d={kind === 'burn' ? 'M14 20l6 6m-6 0 6-6m8 0 6 6m-6 0 6-6' : 'M11 25Q20 24 17 32M22 10Q18 16 25 18M29 33Q28 26 36 26'} stroke={kind === 'burn' ? '#ffb294' : '#edb352'} strokeWidth="4" strokeLinecap="round" fill="none"/>
    </>}
  </svg>;
}

function Bucket() {
  return <svg className="tub" viewBox="0 0 60 50" aria-hidden="true">
    <path d="M6 6h48l-7 40H13Z" stroke="#512839" strokeWidth="4" fill="#fff3d7"/>
    <path d="m17 6 4 39m9-39v39M43 6l-4 39" stroke="#fb6956" strokeWidth="7"/>
    <rect x="3" y="2" width="54" height="9" rx="4" stroke="#512839" strokeWidth="3" fill="#fff3cf"/>
  </svg>;
}

// The server resolves catches. Animate each incoming wave from its reported age.
function Drop({ item, side, remaining }: { item: Wave['items'][number]; side: number; remaining: number }) {
  const duration = 1900;
  const [delay] = useState(remaining - duration);
  return <span className="fall" style={{ left: (2 * side + item.lane + .5) * 25 + '%', animationDuration: duration + 'ms', animationDelay: delay + 'ms' }}>
    <Kernel kind={item.kind} />
  </span>;
}

const art = [hostArt, guestArt];

export function Popcorn({ port, role, peer }: { port: PopcornPort; role: 'host' | 'guest'; peer: boolean }) {
  const self = role === 'host' ? 0 : 1;
  const { current, move, offline, local, collapsed, collapse } = useRound(port);
  const { phase, lanes, previous, elapsed = 0, points = 0, pairs, last, waves } = current;
  const active = phase === 'playing';
  const ended = phase === 'finished';
  const score = last?.scores[self];
  const feedback = last?.pair ? '双星 +5' : score === 1 ? '+1' : score === -2 ? '−2' : '';
  if (collapsed) return <div className="folded">
    <img src={art[self]} alt="" /><button aria-label="展开接爆米花" onClick={() => collapse(false)}>
      <Bucket />{active && peer && lanes[1 - self] !== null ? <span className="playing">搭档正在玩</span> : '接爆米花'}
    </button>
  </div>;
  return <section className="popcorn" aria-label="双猫接爆米花">
    <div className="pc-head">
      <b><Bucket />{phase === 'idle' ? '双猫接爆米花' : points + ' / 36 分'}</b>
      {active && lanes.every(lane => lane !== null) && <span className="pc-team">两人一起接</span>}
      <span>{ended ? '本局结束' : Math.ceil((current.roundMs - elapsed) / 1000) + ' 秒'}</span>
      <button onClick={() => collapse(true)}>收起</button>
    </div>
    <div className="pc-field" onPointerDown={event => {
      const rect = event.currentTarget.getBoundingClientRect();
      const column = Math.floor((event.clientX - rect.left) * 4 / rect.width);
      if (Math.floor(column / 2) === self) move.current(column % 2 ? 1 : 0);
    }}>
      {!active && <div className="pc-message" role="status">
        <strong>{ended ? (points >= 36 ? '接满啦！' : '还差 ' + (36 - points) + ' 分') + ' · 双星 ' + pairs + ' 次' : '点左或右，接爆米花'}</strong>
        <span>{ended ? '点左或右，再玩一局' : '两个人一起拿到 36 分'}</span>
      </div>}
      {active && lanes[self] === null && <div className="pc-tag">
        <span>搭档正在玩，点左或右加入</span>
        {previous && <small>上局{previous.points >= 36 ? '接满啦' : '没接满'} · {previous.points} 分 · 双星 {previous.pairs} 次</small>}
      </div>}
      {active && last && elapsed - last.at < 650 && feedback && <strong className="pc-feedback">{feedback}</strong>}
      {active && waves?.flatMap(wave => wave.items.map((item, side) =>
        <Drop key={wave.at + '-' + side} item={item} side={side} remaining={wave.at - elapsed} />))}
      {art.map((src, i) => {
        const lane = (i === self ? local : undefined) ?? lanes[i] ?? 1 - i;
        return <div key={src} className={'pc-cat' + (i === self ? ' mine' : '')}
          style={{ left: 50 * i + 25 * lane + '%', opacity: i !== self && !peer ? .48 : 1 }}>
          <img src={src} alt={i === 0 ? '白猫' : '灰猫'} /><Bucket />
        </div>;
      })}
    </div>
    <div className="pc-pads">
      {([0, 1] as const).map(lane => <button key={lane} aria-label={lane ? '向右接' : '向左接'}
        onClick={() => move.current(lane)} className={self ? 'grey' : ''}>{lane ? '右 →' : '← 左'}</button>)}
    </div>
    <div className="pc-foot">{offline ? '没连上，点方向键重试' : <>
      <b>你是{self ? '灰猫' : '白猫'}</b><span><Kernel kind="corn" />+1</span>
      <span><Kernel kind="gold" />单星 +1 · 双星 +5</span><span><Kernel kind="burn" />−2</span>
    </>}</div>
  </section>;
}
