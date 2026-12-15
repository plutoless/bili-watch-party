import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { createRoot } from 'react-dom/client';
import { HostHome } from './host-home';
import './tailwind.css';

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
    component: () => <section><h1>配对链接已停用</h1><p>请搭档从房间发送观看链接。</p><a href="/">返回首页</a></section>,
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
