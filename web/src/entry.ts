export {};

const index = location.pathname === '/index.html';
const openPairing = index && new URLSearchParams(location.search).get('manage') === 'pairing';
if (index) history.replaceState(history.state, '', '/' + location.search + location.hash);
const { mountApp } = await import('./main');
await mountApp(openPairing);
