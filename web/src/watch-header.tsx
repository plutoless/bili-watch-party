import type { ReactNode } from 'react';

export function WatchHeader({ children, href }: { children?: ReactNode; href?: string }) {
  const brand = <>
    <svg viewBox="0 0 44 40" fill="none" aria-hidden="true">
      <path d="M14 12 7.5 5Q4 2 4.5 9l1 12M30 12l6.5-7Q40 2 39.5 9l-1 12" fill="currentColor" stroke="currentColor" strokeWidth="3.5" strokeLinejoin="round"/>
      <rect x="2" y="9" width="40" height="28" rx="12" fill="currentColor"/>
      <path d="M18 17Q18 15 20 16L30 22Q32 23 30 24L20 30Q18 31 18 29Z" fill="var(--base)"/>
    </svg>一起看
  </>;
  return <header className="viewing-banner">
    {href ? <a className="brand" href={href} aria-label="一起看，返回首页">{brand}</a> : <span className="brand">{brand}</span>}
    {children}
  </header>;
}
