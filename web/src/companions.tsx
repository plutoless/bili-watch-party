import { useState } from 'react';
import together from './art/together.webp';
import error from './art/error.webp';
import host from './art/host.webp';
import guest from './art/guest.webp';
import ticket from './art/ticket.webp';
import key from './art/key.webp';
import ready from './art/ready.webp';
import audience from './art/audience.webp';
import rest from './art/rest.webp';
import bye from './art/bye.webp';

const art = { together, error, host, guest, ticket, key, ready, audience, rest, bye };
export type Scene = keyof typeof art;

export function Avatar({ seat }: { seat: 'host' | 'guest' }) {
  return <span className={'face ' + seat}><img src={art[seat]} alt="" /></span>;
}

export function Companions({ scene, playful = false }: { scene: Scene; playful?: boolean }) {
  const [toss, setToss] = useState(0);
  const solo = scene === 'host' || scene === 'guest';
  return <div className={'companions ' + scene}>
    <div className={solo ? 'slot' : 'cast'} aria-hidden="true">
      <img alt="" src={art[scene]} />
      {solo && <div className="vacancy"><span>＋</span>{scene === 'host' ? '等搭档' : '等房主'}</div>}
      {scene === 'rest' && <svg className="dusk" viewBox="0 0 90 70">
        <path d="M39 6a20 20 0 1 0 22 28A23 23 0 0 1 39 6" fill="#ffe49e" />
        <path d="M71 8v12m-6-6h12M14 49v10m-5-5h10" stroke="#ffebc8" strokeWidth="4" />
      </svg>}
    </div>
    {playful && <button className="snack" onClick={() => setToss(n => n + 1)}>接一颗爆米花</button>}
    {playful && toss > 0 && <span className="snack-count" role="status">已接住 {toss} 颗</span>}
  </div>;
}
