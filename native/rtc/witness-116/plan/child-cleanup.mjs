// Keep protocol failure and owned child exit observations independent.
export async function closeOwnedChild({ child, state, waitClosed, emit, closeMs = 6800, role = 'native' }) {
  const trouble = [];
  const failed = (stage, error) => {
    trouble.push({ stage, error: String(error) });
    emit(role === 'native' ? 'close-failure' : role + '-close-failure', trouble.at(-1));
  };
  let forced = false;
  try { child.stdin.end(); } catch (error) { failed('stdin-eof', error); }
  try {
    await waitClosed(closeMs, 'exact ' + role + ' close');
  } catch (error) {
    failed('bounded-close', error);
    if (!state.closed) {
      forced = true;
      try {
        if (!child.kill('SIGKILL')) failed('kill', new Error('Exact child did not accept SIGKILL'));
      } catch (error) { failed('kill', error); }
      try { await waitClosed(1000, 'exact ' + role + ' reaped'); }
      catch (reapError) { failed('bounded-reap', reapError); }
    }
  }
  const receipt = { pid: child.pid, closed: state.closed, code: state.code, signal: state.signal, forced, trouble };
  emit(role + '-child-close', receipt);
  return receipt;
}

export async function readAndCloseOpening({ collect, firstError, latch, ...owned }) {
  let result;
  try { result = await collect(); }
  catch (error) { latch(error); }
  const receipt = await closeOwnedChild({ ...owned, closeMs: 750, role: 'reader' });
  if (firstError()) throw firstError();
  if (!receipt.closed || receipt.code !== 0 || receipt.signal !== null || receipt.trouble.length) {
    const error = new Error('Owned opening reader did not close cleanly');
    latch(error);
    throw error;
  }
  return result;
}
