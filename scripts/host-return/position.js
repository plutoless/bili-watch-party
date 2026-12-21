// WebKit can replay buffered dialogue after pause. Reset only the local
// decoder. The file URL, destination, canvas and two RTC tracks stay stable.
export async function positionPlayer(player, target, reload, signal) {
  function waitFor(type, start) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const clean = () => {
        player.removeEventListener(type, done);
        player.removeEventListener('error', failed);
        signal.removeEventListener('abort', failed);
      };
      function done() { clean(); resolve(); }
      function failed() { clean(); reject(Error('Source no longer available')); }
      player.addEventListener(type, done);
      player.addEventListener('error', failed);
      signal.addEventListener('abort', failed);
      try { start(); } catch { failed(); }
    });
  }
  if (reload) await waitFor('loadeddata', () => player.load());
  if (target !== 0 || !reload) await waitFor('seeked', () => { player.currentTime = target; });
  signal.throwIfAborted();
  if (player.readyState < 2) throw Error('No picture at target');
}
