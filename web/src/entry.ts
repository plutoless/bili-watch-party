export {};

if (location.pathname === '/index.html') history.replaceState(history.state, '', '/');
const { mountApp } = await import('./main');
await mountApp();
