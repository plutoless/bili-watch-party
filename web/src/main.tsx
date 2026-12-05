import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { createRoot } from 'react-dom/client';
import { GuestInvitationPage } from './guest-invitation';
import { GuestPairingPage } from './guest-pairing';
import { HostHome } from './host-home';
import { mountInvitation } from './invitation-playback';
import { takePairingReturn } from './pairing-handoff';
import './tailwind.css';

async function candidateRouter(openPairing: boolean) {
  const rootRoute = createRootRoute();
  const pairingReturn = location.pathname === '/' ? takePairingReturn() : null;
  const invitation = location.pathname.startsWith('/invite/')
    ? await mountInvitation(location.pathname.replace('/invite/', '/api/rooms/')) : null;
  const roomModule = location.pathname.startsWith('/rooms/') ? await import('./room-page') : null;
  const room = await roomModule?.prepareRoomPage();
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
  const invitationRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/invite/$roomId',
    component: function InvitationRoute() {
      const { roomId } = invitationRoute.useParams();
      return invitation && <GuestInvitationPage roomId={roomId} playback={invitation.playback} />;
    },
  });
  const roomRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/rooms/$roomId',
    component: () => roomModule && room && <roomModule.RoomPage {...room} />,
  });
  const router = createRouter({ routeTree: rootRoute.addChildren([homeRoute, pairingRoute, invitationRoute, roomRoute]) });
  return { router, mount: room?.mount ?? invitation?.mount ?? document.querySelector('main') };
}

declare module '@tanstack/react-router' {
  interface Register { router: Awaited<ReturnType<typeof candidateRouter>>['router'] }
}

export async function mountCandidate(openPairing: boolean) {
  const { router, mount } = await candidateRouter(openPairing);
  if (!mount) throw new Error('Missing web candidate mount');
  createRoot(mount).render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}
