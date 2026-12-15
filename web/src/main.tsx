import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { createRoot } from 'react-dom/client';
import { GuestPairingPage } from './guest-pairing';
import { HostHome } from './host-home';
import { takePairingReturn } from './pairing-handoff';
import './tailwind.css';

async function appRouter(openPairing: boolean) {
  const rootRoute = createRootRoute();
  const pairingReturn = location.pathname === '/' ? takePairingReturn() : null;
  const roomModule = location.pathname.startsWith('/rooms/') ? await import('./room-page') : null;

  const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    component: () => <HostHome pairingReturn={pairingReturn} openPairing={openPairing} />,
  });
  const pairingRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/pair',
    component: GuestPairingPage,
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

export async function mountApp(openPairing: boolean) {
  const { router, mount } = await appRouter(openPairing);
  if (!mount) throw new Error('Missing React mount');
  createRoot(mount).render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}
