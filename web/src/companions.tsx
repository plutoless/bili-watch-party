import { useEffect, useState } from 'react';
import together from './art/together.webp';

export type Seat = 'host' | 'guest';
export type Mood = 'awake' | 'sleep' | 'puzzled';
const artwork = import.meta.glob('./art/*-*.webp', { eager: true, import: 'default' }) as Record<string, string>;

export function Companions({ presence, mood = 'awake', hero = false, playful = false, complete = false }: {
  presence?: Partial<Record<Seat, boolean>>;
  mood?: Mood;
  hero?: boolean;
  playful?: boolean;
  complete?: boolean;
}) {
  const [toss, setToss] = useState(0);
  const [gaze, setGaze] = useState<'look-left' | 'look-right'>();
  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => {
    const changed = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  const interactive = playful || hero;
  const pose = mood === 'awake' && interactive && gaze ? gaze : mood;
  const occupancy = !presence || presence.host && presence.guest ? 'both' : presence.host ? 'host' : presence.guest ? 'guest' : 'empty';
  const [previous, setPrevious] = useState(occupancy);
  const [arrival, setArrival] = useState<Seat>();
  if (previous !== occupancy) {
    setPrevious(occupancy);
    setArrival(occupancy === 'both' && previous === 'host' ? 'guest' :
      occupancy === 'both' && previous === 'guest' ? 'host' : undefined);
  }
  return <div className={'companions' + (occupancy === 'both' ? ' paired' : '') + (complete ? ' complete' : '')} data-arrival={arrival} data-mood={mood} data-hidden={!visible}>
    <div className="cast" aria-hidden="true"
      onPointerMove={interactive ? event => {
        const box = event.currentTarget.getBoundingClientRect();
        setGaze(event.clientX < box.left + box.width / 2 ? 'look-left' : 'look-right');
      } : undefined}
      onPointerLeave={interactive ? () => setGaze(undefined) : undefined}>
      {hero && pose === 'awake' ? <img className="together" src={together} alt="" /> :
        (['guest', 'host'] as const).map(seat => !presence || presence[seat]
          ? <div className={'character ' + seat} key={seat}>
            <img src={artwork['./art/' + seat + '-' + pose + '.webp']} alt="" />
            {mood === 'awake' && <img className="blink" src={artwork['./art/' + seat + '-blink.webp']} alt="" />}
          </div>
          : <div className={'empty-seat ' + seat} key={seat}><span>＋</span>{seat === 'host' ? '等房主入座' : '等你入座'}</div>)}
      <i className="spark">{mood === 'sleep' ? 'Z' : mood === 'puzzled' ? '？' : '✦'}</i>
      <i className="spark small">{mood === 'sleep' ? 'z' : '✦'}</i>
      {toss > 0 && playful && <span className="kernel" key={toss}>🍿</span>}
    </div>
    {playful && <button className="snack" onClick={() => setToss(n => n + 1)}>接一颗爆米花</button>}
    {toss > 0 && playful && <span className="snack-count" role="status">已接住 {toss} 颗</span>}
  </div>;
}
