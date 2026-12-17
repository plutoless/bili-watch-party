import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { createRoot } from 'react-dom/client';
import { HostHome } from './host-home';
import './tailwind.css';
import { Companions } from './companions';
import { WatchHeader } from './watch-header';

async function appRouter() {
  const rootRoute = createRootRoute();
  const roomModule = location.pathname.startsWith('/rooms/') ? await import('./room-page') : null;

  const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    component: HostHome,
  });
  const pairingRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/pair',
    component: () => <section className="lobby"><WatchHeader /><div className="composition"><div className="intro"><h1>换张新票吧。</h1></div><Companions mood="puzzled" /><div className="panel"><p>配对链接已停用，请房主发来房间的观看链接。</p><a className="primary" href="/">返回首页</a></div></div></section>,
  });
  const roomRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/rooms/$roomId',
    remountDeps: ({ params }) => params.roomId,
    component: () => roomModule && <roomModule.RoomPage />,
  });
  const router = createRouter({ routeTree: rootRoute.addChildren([homeRoute, pairingRoute, roomRoute]) });
  return { router, mount: document.querySelector('main') };
}

declare module '@tanstack/react-router' {
  interface Register { router: Awaited<ReturnType<typeof appRouter>>['router'] }
}

export async function mountApp() {
  const { router, mount } = await appRouter();
  if (!mount) throw new Error('Missing React mount');
  createRoot(mount).render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}
