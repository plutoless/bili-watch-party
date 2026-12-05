export {};

const openPairing = location.pathname === '/index.html' &&
  new URLSearchParams(location.search).get('manage') === 'pairing';
if (openPairing) history.replaceState(history.state, '', '/');

if (location.pathname === '/' || location.pathname === '/pair' || location.pathname.startsWith('/invite/')) {
  const { mountCandidate } = await import('./main');
  await mountCandidate(openPairing);
} else {
  // Room uses the released entry and keeps its existing playback and seat lifecycle.
  const legacy = '/app.js';
  await import(/* @vite-ignore */ legacy);
}
