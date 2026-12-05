import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { createRoot } from 'react-dom/client';
import { HostHome } from './host-home';
import { takePairingReturn } from './pairing-handoff';
import './tailwind.css';

const pairingReturn = takePairingReturn();
const rootRoute = createRootRoute();
const homeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: () => <HostHome pairingReturn={pairingReturn} />,
});
const router = createRouter({ routeTree: rootRoute.addChildren([homeRoute]) });

declare module '@tanstack/react-router' {
  interface Register { router: typeof router }
}

const mount = document.querySelector('main');
if (!mount) throw new Error('Missing homepage mount');

createRoot(mount).render(
  <QueryClientProvider client={new QueryClient()}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
