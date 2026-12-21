// Isolated host-only client. The audience, including the host's, stays in rtc-receiver.js.
export function hostPublisher(output) {
  let last, reply, closing;
  const close = () => closing ??= Promise.resolve(output.close());
  async function apply(command) {
    const { publication, lease, seq, kind, commandId } = command;
    const key = { publication, lease, seq };
    if (kind === 'prepare') {
      await output.publish(command.grant);
      return { ...key, kind: 'prepared' };
    }
    if (kind === 'renew') {
      await output.renew(command.token);
      return { ...key, kind: 'renewed' };
    }
    if (kind === 'release') {
      await output.play();
      return { ...key, kind: 'started' };
    }
    if (kind === 'seek' || kind === 'pause') output.pause();
    if (kind === 'seek') await output.seek(command.target);
    if (closing) throw Error('Retired source');
    const position = output.position;
    const playing = kind === 'play' || kind === 'seek' && command.playing;
    if (playing) await output.play();
    return { ...key, kind: 'applied', commandId, position, playing };
  }
  return {
    async handle(command) {
      const { kind, seq, publication, lease } = command;
      if (closing || !lease || !publication || !Number.isSafeInteger(seq) ||
          last && (last.lease !== lease || last.publication !== publication)) throw Error('Foreign page');
      if (last && seq === last.seq && JSON.stringify(last) === JSON.stringify(command)) return reply;
      if (seq !== (last?.seq ?? 0) + 1 ||
          !(last ? ['release','play','pause','seek','renew'].includes(kind) : kind === 'prepare')) {
        throw Error('Invalid command');
      }
      last = command;
      reply = apply(command);
      return reply;
    },
    close,
  };
}
