import type { ReactNode } from 'react';

export function WatchHeader({ children, href }: { children?: ReactNode; href?: string }) {
  const brand = <><i aria-hidden="true" />一起看</>;
  return <header className="viewing-banner">
    {href ? <a className="brand" href={href}>{brand}</a> : <span className="brand">{brand}</span>}
    {children}
  </header>;
}
