const firstPlaybackLimitMs = 30_000;

export async function withinFirstPlayback(approvedAt, run, {
  now = () => performance.now(), schedule = setTimeout, cancel = clearTimeout,
} = {}) {
  const expiresAt = approvedAt + firstPlaybackLimitMs;
  const remaining = () => expiresAt - now();
  const pending = new Set();
  let stopped;

  function deadline(stage = pending.values().next().value) {
    const where = stage ? ' during ' + stage : '';
    const elapsed = Math.round(now() - approvedAt);
    return new Error('Initial playback exceeded the approval deadline of 30,000 ms' + where +
      ' (elapsed ' + elapsed + ' ms)');
  }

  function ensureTime(stage) {
    if (stopped) throw stopped;
    const left = remaining();
    if (left <= 0) throw (stopped ??= deadline(stage));
    return left;
  }

  async function wait(stage, action, localLimit = firstPlaybackLimitMs, verify) {
    const timeout = Math.min(localLimit, ensureTime(stage));
    pending.add(stage);
    try {
      const result = await action(timeout);
      ensureTime(stage);
      // Latch assertion failures before a parallel wait can replace them.
      verify?.(result);
      return result;
    } catch (error) {
      stopped ??= remaining() <= 0 ? deadline(stage) : new Error(stage + ': ' + error.message, { cause: error });
      throw stopped;
    } finally {
      pending.delete(stage);
    }
  }

  const initialRemaining = ensureTime();
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = schedule(() => reject(stopped ??= deadline()), Math.ceil(initialRemaining));
  });
  try {
    await Promise.race([timedOut, run(wait)]);
    ensureTime();
  } catch (error) {
    stopped ??= error;
    throw stopped;
  } finally {
    cancel(timer);
  }
}
