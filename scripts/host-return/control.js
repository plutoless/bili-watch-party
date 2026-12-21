// Test-page counterpart of the two existing Room playback actions.
export async function sendControl(post, publication, action) {
  const { playback } = await post('presence', {});
  const phase = action === 'pause' ? 'playing' : action === 'play' ? 'paused' : undefined;
  if (!phase || playback.phase !== phase || playback.publication !== publication ||
      !playback.control?.revision || playback.control.pending || playback.control.failure) {
    throw Error('Not the expected Room state');
  }
  return post('playback', {
    publication, action, commandId: crypto.randomUUID(), controlRevision: playback.control.revision,
  });
}
