// Single-use isolated prototype. Never grant a successor page the old publication.
import { randomUUID } from 'node:crypto';

export function createHostTrial({ grant, audience, expiresAt, renew, signSource, now = Date.now, timeout = 10000 }) {
  if (new Set([grant, ...audience].map(g => g.uid)).size !== audience.length + 1 ||
      audience.some(g => g.publisher !== grant.uid || g.channel !== grant.channel || g.app !== grant.app)) {
    throw Error('Invalid audience grants');
  }
  let selected, page, session, waiting, pending, heartbeat, seq = 0, retired = false;
  const shutdown = Promise.withResolvers();
  let closed = false;
  const current = () => !retired && page?.current() && now() < expiresAt;
  function finish(request, value) {
    if (!request) return;
    clearTimeout(request.timer);
    request.resolve(value);
  }
  function answer(value) {
    finish(waiting, value);
    waiting = undefined;
  }
  function settle(value) {
    finish(pending, value);
    pending = undefined;
  }
  function stop() {
    if (retired) return;
    retired = true;
    clearTimeout(heartbeat);
    settle(null);
    answer(null);
  }
  function lost() {
    if (retired) return;
    stop();
    session?.onLoss({ code: 'rtc-connection-interrupted' });
  }
  function exchange(fields) {
    if (pending || !current() || !session.isCurrent()) return Promise.resolve(null);
    clearTimeout(heartbeat);
    const message = { ...fields, seq: ++seq, lease: page.lease, publication: session.generation };
    pending = { message, ...Promise.withResolvers(), timer: setTimeout(lost, timeout) };
    answer(message);
    return pending.promise;
  }
  async function poll({ roomId, attempt, binding, lease, current: owns, register, verifiedBackup, reply }) {
    if (retired || !owns() || !binding || !lease) return null;
    page ??= { roomId, attempt, binding, lease, current: owns };
    if (page.roomId !== roomId || page.attempt !== attempt || page.binding !== binding || page.lease !== lease) return null;
    if (!current()) { lost(); return null; }
    if (register) {
      if (session) return null;
      if (!signSource) return { kind: 'registered' };
      const backup = verifiedBackup();
      if (!backup || selected) return null;
      const sourceUrl = await signSource(backup.key);
      if (session || selected || !current() || verifiedBackup()?.key !== backup.key ||
          URL.parse(sourceUrl)?.protocol !== 'https:') return null;
      selected = backup;
      return { kind: 'registered', sourceUrl };
    }
    if (reply) {
      if (reply.publication !== session?.generation || reply.lease !== lease || reply.seq !== seq) return null;
      if (reply.kind === 'lost' || reply.kind === 'source-ended' || reply.kind === 'failed') {
        lost();
        return null;
      }
      if (waiting) return null;
      if (pending) settle(reply);
    }
    if (waiting) return null;
    if (pending) return pending.message;
    clearTimeout(heartbeat);
    // A presence update cannot establish that the separate publisher is still polling.
    heartbeat = setTimeout(lost, 8000);
    waiting = { ...Promise.withResolvers(), timer: setTimeout(() => answer({ kind: 'idle' }), 1000) };
    const result = await waiting.promise;
    if (!current() || session && !session.isCurrent()) { lost(); return null; }
    return result;
  }
  function prepare(scope, signal, authority) {
    if (session || !current() || page.roomId !== scope.roomId || page.attempt !== scope.attempt ||
        signSource && (!selected || selected.path !== authority.source) ||
        authority.startPosition || signal.aborted) throw Error('No current trial page');
    session = { ...authority, generation: scope.generation };
    signal.addEventListener('abort', stop, { once: true });
    const roles = new WeakMap();
    const unused = [...audience];
    const prepared = exchange({ kind: 'prepare', grant }).then(reply => {
      if (reply?.kind !== 'prepared' || !current()) throw Error('Host preparation failed');
    });
    function checkSeat(seatCurrent) {
      const reason = authority.audienceReason(seatCurrent, () => ({ now: now(), credentialsCurrent: current() }));
      if (reason) throw Error('Stale seat');
    }
    let started = false;
    const controls = {
      // No qualified end-of-stream or drain signal in the continuous trial.
      completion: new Promise(() => {}),
      async execute(operation, valid) {
        const { action, commandId, position, playing } = operation;
        const uncertain = { operation, outcome: 'unconfirmed' };
        if (!started || !valid() || operation.publication !== scope.generation ||
            operation.roomId !== scope.roomId || !['pause', 'play', 'seek'].includes(action)) return uncertain;
        if (action === 'seek' && !(Number.isFinite(position) && position >= 0 && position < Math.min(authority.duration, 106))) {
          return { operation, outcome: 'refused' };
        }
        const result = await exchange({ kind: action, commandId,
          ...(action === 'seek' && { target: position, playing }) });
        if (!valid() || !current() || result?.commandId !== commandId) return uncertain;
        if (result.kind === 'refused') return { operation, outcome: 'refused' };
        if (result.kind !== 'applied' || result.playing !== playing || !Number.isFinite(result.position) ||
            result.position < 0 || result.position >= authority.duration ||
            action === 'seek' && result.position !== position) return uncertain;
        return { operation, outcome: 'applied', playing, position: result.position };
      },
    };
    return {
      prepared, controls,
      credentialsCurrent: current,
      credentialRemainingMs: () => expiresAt - now(),
      async renewPublisher() {
        try {
          if (!current()) throw Error('Stale host');
          const next = await renew(grant.uid);
          if (!current() || !(next.expiresAt > now()) ||
              (await exchange({ kind: 'renew', token: next.token }))?.kind !== 'renewed' || !current()) {
            throw Error('Host renewal failed');
          }
          expiresAt = next.expiresAt;
        } catch (error) {
          stop();
          throw error;
        }
      },
      bind(role, seatCurrent) {
        checkSeat(seatCurrent);
        const rtc = unused.shift();
        if (!rtc) throw Error('No remaining trial receiver');
        const binding = { scope, rtc, proof: randomUUID(), receiverId: randomUUID() };
        roles.set(binding, role);
        return binding;
      },
      verify: (role, binding, proof) => current() && roles.get(binding) === role && binding.proof === proof,
      async release(permit) {
        await prepared;
        if (started || permit.scope !== scope || pending || !current() || !permit.isCurrent() || !permit.dispatch()) return;
        const reply = await exchange({ kind: 'release' });
        if (reply?.kind === 'started' && current() && permit.isCurrent()) { started = true; return { scope }; }
      },
      // A page receipt cannot prove closure. The launcher owns the isolated browser.
      retire() { stop(); return closed; },
      retirementConfirmed: shutdown.promise,
      resourcesClosed: () => closed,
      reconcileClose: () => closed,
    };
  }
  return { prepare, poll, lost, browserClosed() { stop(); closed = true; shutdown.resolve(true); } };
}
