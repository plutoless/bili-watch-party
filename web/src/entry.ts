export {};

const openPairing = location.pathname === '/index.html' &&
  new URLSearchParams(location.search).get('manage') === 'pairing';
if (openPairing) history.replaceState(history.state, '', '/');

if (location.pathname === '/' || location.pathname === '/pair' || location.pathname.startsWith('/invite/') ||
    location.pathname.startsWith('/rooms/')) {
  const { mountCandidate } = await import('./main');
  await mountCandidate(openPairing);
} else {
  const { loadRoomWorkflow } = await import('./room-workflow');
  (await loadRoomWorkflow()).startLegacyApp();
}
