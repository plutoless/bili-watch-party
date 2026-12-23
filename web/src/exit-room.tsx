import { useRef, useState } from 'react';
import { DeviceIcon } from './device-icon';
import type { RoomAction, RoomView } from './room-presentation';
import './room-header.css';

type Active = Extract<RoomView, { actions: object }>;

export function ExitRoom({ view, onAction }: { view: Active; onAction: (action: RoomAction) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [ending, setEnding] = useState(false);
  const end = view.actions.end ? 'end' : 'end-interruption';
  const canEnd = view.role === 'host' && view.actions[end];
  const confirmEnd = ending && canEnd;
  return <>
    <button className="room-tool leave" aria-label="离开房间" title="离开房间" aria-haspopup="dialog"
      onClick={() => dialog.current?.showModal()}><DeviceIcon name="leave" />离开</button>
    <dialog ref={dialog} className="leave-sheet" aria-labelledby="leave-heading" onClose={() => setEnding(false)}>
      <h2 id="leave-heading">{confirmEnd ? '结束两个人的观影？' : '要离开房间吗？'}</h2>
      <p>{confirmEnd ? '你和搭档都会离开，聊天记录会清空，原来的链接也将失效。' :
        view.interrupted ? '仅离开会保留房间和原有的续播期限。' : '只离开你的座位，仍可通过原链接回来。'}</p>
      <div>
        <button ref={cancel} autoFocus onClick={() => dialog.current?.close()}>取消</button>
        {confirmEnd ? <button className="end" disabled={canEnd !== 'enabled'} onClick={() => {
          dialog.current?.close();
          onAction(end);
        }}>确认结束</button> : <a href="/">仅离开房间</a>}
      </div>
      {canEnd && !confirmEnd && <button className="end-choice" disabled={canEnd !== 'enabled'}
        onClick={() => { setEnding(true); cancel.current?.focus(); }}>结束房间 <span aria-hidden="true">›</span></button>}
    </dialog>
  </>;
}
