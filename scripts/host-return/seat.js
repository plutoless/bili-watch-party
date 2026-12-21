// Receiver failures never control the independently leased publisher.
export function watchSeat({ receiver, video, post, opening, interrupted }) {
  let current, detached = false, sequence = 0;
  function report(slot, action) {
    return post('playback', { action, revision: slot.revision, publication: slot.publication,
      proof: slot.proof, sequence: ++sequence });
  }
  async function withdraw(slot) {
    if (slot !== current || !opening() || slot.withdrawn) return;
    slot.withdrawn = true;
    try { await report(slot, 'media-pending'); } catch { /* May already be retired. */ }
    interrupted('readiness withdrawn');
  }
  async function lost(slot) {
    if (slot !== current) return;
    current = undefined;
    try {
      slot.connection.detach();
      const replacement = await report(slot, 'lost');
      if (detached) return;
      if (opening() || replacement.playback.publication !== slot.publication) {
        return interrupted('receiver');
      }
      await connect(replacement);
    } catch { interrupted('receiver'); }
  }
  async function connect(view) {
    const { publication, revision, receiver: binding } = view.playback;
    if (!binding) throw Error('No receiver');
    const slot = current = { publication, revision, proof: binding.proof };
    slot.connection = receiver.attach({
      binding, video, opening,
      scope: { roomId: view.id, attempt: view.attempt, epoch: revision, version: 0, generation: publication },
      onLoss: () => lost(slot), onInterruption: () => withdraw(slot),
    });
    await slot.connection.tracksReady;
    await slot.connection.authorize({ gesture: false, current: () => slot === current && !slot.withdrawn });
  }
  return {
    connect,
    async ready() {
      if (!current || current.withdrawn || !current.connection.tracksPresent()) throw Error('Stale readiness');
      return report(current, 'ready');
    },
    hidden() { if (current) return withdraw(current); },
    detach() {
      detached = true;
      const slot = current;
      current = undefined;
      return slot?.connection.detach();
    },
  };
}
