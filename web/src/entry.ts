export {};

if (location.pathname === '/') {
  void import('./main');
} else {
  // The static candidate uses the same rewrites and legacy Room, invite and Pairing pages.
  const legacy = '/app.js';
  await import(/* @vite-ignore */ legacy);
  if (location.pathname === '/index.html' && new URLSearchParams(location.search).get('manage') === 'pairing') {
    const home = document.querySelector<HTMLElement>('#home');
    const dialog = document.querySelector<HTMLDialogElement>('#pairing-tools');
    const trigger = document.querySelector<HTMLButtonElement>('#open-pairing');
    if (home && dialog && trigger) {
      const openPairing = () => {
        if (home.hidden) return;
        observer.disconnect();
        dialog.addEventListener('close', () => location.replace('/'), { once: true });
        trigger.click();
      };
      const observer = new MutationObserver(openPairing);
      observer.observe(home, { attributeFilter: ['hidden'] });
      openPairing();
    }
  }
}
