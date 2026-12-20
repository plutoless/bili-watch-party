import { useId, useLayoutEffect, useRef, useState } from 'react';

export function FilmTitle({ title, heading = false, id }: { title: string; heading?: boolean; id?: string }) {
  const Title = heading ? 'h1' : 'strong';
  const labelId = useId();
  const text = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const sheet = useRef<HTMLDialogElement>(null);
  const [truncated, setTruncated] = useState(false);

  useLayoutEffect(() => {
    const element = text.current!;
    const measure = () => {
      // A previous disclosure arrow must not keep a now-short title truncated after rotation.
      element.toggleAttribute('data-measuring', true);
      const overflow = element.scrollHeight > element.clientHeight + 1;
      element.removeAttribute('data-measuring');
      setTruncated(overflow);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element.parentElement!);
    measure();
    return () => observer.disconnect();
  }, [title]);

  return <>
    <Title id={id} className="film-title">
      <span ref={text} aria-hidden={truncated}>{title}</span>
      {truncated && <button ref={button} aria-label={'查看完整片名，' + title} aria-haspopup="dialog"
        onClick={() => sheet.current?.showModal()}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3 6 5 5 5-5" /></svg>
      </button>}
    </Title>
    <dialog ref={sheet} className="title-sheet" aria-labelledby={labelId}
      onClose={() => button.current?.focus({ preventScroll: true })}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientY < box.top || event.clientY > box.bottom ||
          event.clientX < box.left || event.clientX > box.right) event.currentTarget.close();
      }}>
      <div className="sheet-bar"><b id={labelId}>完整片名</b>
        <button onClick={() => sheet.current?.close()} aria-label="关闭">×</button>
      </div>
      <p>{title}</p>
    </dialog>
  </>;
}
