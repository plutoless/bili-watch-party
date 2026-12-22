export function bufferedRanges(player) {
  const ranges = player.buffered;
  if (!ranges) return undefined;
  return Array.from({ length: ranges.length }, (_, i) => [ranges.start(i), ranges.end(i)]);
}

export function bufferStatus(ranges, target) {
  if (!ranges || !Number.isFinite(target)) return 'unknown';
  return ranges.some(([start, end]) => start <= target && target < end) ? 'buffered' : 'unbuffered';
}

export async function positionPlayer(player, target, reset, signal) {
  signal.throwIfAborted();
  const canReuseBuffer = reset && player.muted && bufferStatus(bufferedRanges(player), target) === 'buffered';
  if (canReuseBuffer && player.currentTime === target && player.readyState >= 2) return;
  const reload = reset && !canReuseBuffer;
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
