import { randomUUID, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { macManifest } from '../rtc-runtime.js';
import { remoteImporter, macDownload } from './importer.js';
import { connection } from './wire.js';

function requireCurrent(ok) {
  if (!ok) throw new Error('Inactive Mac publication');
}

export function createMacPublisher({ agora, key }) {
  if (!agora || !/^[A-Za-z0-9_-]{43,128}$/.test(key)) throw new Error('Incomplete Mac configuration');
  const rooms = new Map();
  let session, server;
  const now = agora.clockNow;
  const importer = remoteImporter(() => session);

  function connect(send) {
    requireCurrent(!session);
    const jobs = new Map();
    const wire = connection(send, (id, op, data) => {
      requireCurrent(session?.wire === wire);
      if (op === 'film-progress') return importer.progress(id, data);
      if (op === 'discard') return importer.discard?.(id);
      const job = jobs.get(id);
      requireCurrent(job && !job.closed && session?.wire === wire);
      if (op === 'lease') {
        requireCurrent(!job.stopping && job.current());
        requireCurrent(!job.until || job.until > now());
        job.until = now() + 6500;
        clearTimeout(job.watch);
        job.watch = setTimeout(() => {
          if (job.stopping || job.closed) return;
          if (job.taken) job.lost?.();
          else wire.cancel(id, 'stage');
        }, 6500);
        job.watch.unref();
        return true;
      }
      if (op === 'progress' && job.current() && !job.taken) {
        if (data.status === 'downloading')
          job.changed({ state: 'restoring', download: macDownload(data.download) });
        if (data.status === 'preparing')
          job.changed({
            state: 'fetching',
            processingPercent: Number.isInteger(data.processingPercent) ? data.processingPercent : undefined,
          });
      }
      if (op === 'opening' && ['receiver-readiness', 'rtc-warmup'].includes(data)) job.onStage?.(data);
      if (op === 'lost' && !job.stopping) job.lost?.(data);
      if (op === 'complete') job.complete?.(data);
      if (op === 'checkpoint') job.progress?.(data);
    });
    session = { jobs, wire };
    queueMicrotask(() => {
      for (const job of rooms.values()) if (job.stopping) void job.stop(job.save);
    });
    return {
      receive: wire.receive,
      close() {
        if (session?.wire !== wire) return;
        session = undefined;
        wire.close();
        for (const job of jobs.values()) {
          clearTimeout(job.watch);
          if (!job.stopping) job.lost?.();
        }
      },
    };
  }

  function attach(http) {
    server = new WebSocketServer({ noServer: true, maxPayload: 16384, perMessageDeflate: false });
    http.on('upgrade', (req, socket, head) => {
      if (req.url !== '/api/mac-publisher' || req.headers.origin) return socket.destroy();
      server.handleUpgrade(req, socket, head, (ws) => {
        let link,
          alive = true;
        const timeout = setTimeout(() => ws.terminate(), 5000);
        const heartbeat = setInterval(() => {
          if (!alive) return ws.terminate();
          alive = false;
          ws.ping();
        }, 3000);
        ws.on('pong', () => {
          alive = true;
        });
        ws.on('error', () => ws.terminate());
        ws.on('close', () => {
          clearTimeout(timeout);
          clearInterval(heartbeat);
          link?.close();
        });
        ws.on('message', (bytes, binary) => {
          try {
            if (binary) throw new Error();
            const msg = JSON.parse(bytes.toString());
            if (link) return void link.receive(msg).catch(() => ws.terminate());
            if (
              msg?.runtime !== macManifest ||
              msg.direct !== true ||
              typeof msg.key !== 'string' ||
              !timingSafeEqual(Buffer.from(key), Buffer.from(msg.key))
            )
              return ws.terminate();
            link = connect((message) => ws.send(JSON.stringify(message)));
            clearTimeout(timeout);
            ws.send(JSON.stringify({ accepted: true }));
          } catch {
            ws.terminate();
          }
        });
      });
    });
  }

  async function stage(input) {
    const { roomId, source, changed, signal } = input;

    for (;;) {
      signal.throwIfAborted();
      const entry = source();
      requireCurrent(entry);
      if (!session || rooms.has(roomId)) {
        changed({ state: !session ? 'offline' : 'closing' });
        await delay(500, undefined, { signal });
        continue;
      }
      const active = session;
      const id = randomUUID();
      const job = {
        id,
        roomId,
        source: entry,
        digest: entry.digest,
        changed,
        until: 0,
        current() {
          if (
            session !== active ||
            rooms.get(roomId) !== job ||
            signal.aborted ||
            job.closed ||
            job.stopping ||
            (job.until && job.until <= now())
          )
            return false;
          if (job.released) return true;
          const check = source();
          return (
            check?.reference?.sourceId === entry.reference.sourceId &&
            check.digest === entry.digest &&
            check.size === entry.size
          );
        },
        call: (op, data, wait) => active.wire.call(id, op, data, wait),
      };
      job.watch = setTimeout(() => active.wire.cancel(id, 'stage'), 6500);
      job.watch.unref();
      active.jobs.set(id, job);
      rooms.set(roomId, job);
      const confirmed = Promise.withResolvers();
      job.confirmed = confirmed.promise;
      let retirement;
      job.stop = (save) => {
        if (job.closed) return confirmed.promise;
        if (retirement) return retirement;
        job.stopping = true;
        job.save = save;
        clearTimeout(job.watch);
        active.wire.cancel(id, 'stage');
        retirement = (async () => {
          const peer = session;
          let receipt;
          if (peer) {
            try {
              receipt = await peer.wire.call(id, 'retire', Boolean(save), 16000);
            } catch {}
          }
          const exact = receipt === true || (job.generation && receipt?.publication === job.generation);
          if (!exact && job.taken) {
            // Retain uncertain End until an exact receipt. A failed publication
            // can be isolated after the non-renewable native lease expires.
            if (!job.interrupted && !save) return false;
            if (job.until > now()) await delay(job.until - now());
            if (job.until > now()) return false;
            receipt = true;
          }
          job.closed = true;
          active.jobs.delete(id);
          if (rooms.get(roomId) === job) rooms.delete(roomId);
          if (peer && exact) void peer.wire.call(id, 'forget').catch(() => {});
          confirmed.resolve(receipt || true);
          return receipt || true;
        })().finally(() => {
          retirement = undefined;
        });
        return retirement;
      };
      const cancel = () => {
        void job.stop(false);
      };
      signal.addEventListener('abort', cancel, { once: true });
      changed({ state: 'fetching' });
      try {
        const ready = await job.call(
          'stage',
          { reference: entry.reference, source: entry.source, size: entry.size, digest: entry.digest },
          0,
        );
        requireCurrent(ready === true && job.current());
        job.take = () => {
          requireCurrent(job.current() && !job.taken);
          job.taken = true;
          signal.removeEventListener('abort', cancel);
        };
        return { ...entry, ticket: job };
      } catch (error) {
        signal.removeEventListener('abort', cancel);
        await job.stop(false);
        if (active === session) throw error;
      }
    }
  }

  function prepare(scope, signal, authority) {
    const {
      ticket: job,
      duration,
      startPosition,
      verifiedAudioTail,
      isCurrent,
      audienceReason,
      onLoss,
    } = authority;
    requireCurrent(job.roomId === scope.roomId);
    const signer = agora.acquirePublisher({ scope, duration, isCurrent, audienceReason, remote: true });
    const grant = signer.publisherGrant();
    const remaining = () => authority.startupWindow() - now();
    const budget = remaining();
    job.take();
    job.generation = scope.generation;
    job.onStage = authority.onStage;
    job.lost = (error) => {
      job.interrupted = true;
      onLoss(error);
    };
    const bindings = new WeakMap();
    const completion = Promise.withResolvers();
    let seek,
      checkpoint,
      aspect,
      dispatched,
      sequence = 0;
    const prepared = job
      .call('prepare', { scope, duration, startPosition, verifiedAudioTail, budget, grant }, budget)
      .then((result) => {
        requireCurrent(result?.ready && job.current() && isCurrent());
        aspect = result.aspect;
      });
    job.progress = (data) => {
      if (
        data?.publication === scope.generation &&
        Number.isSafeInteger(data.sequence) &&
        data.sequence > sequence &&
        data.seekId === seek?.commandId &&
        Number.isFinite(data.position) &&
        data.position >= (checkpoint?.position ?? 0) &&
        data.position < duration
      ) {
        sequence = data.sequence;
        checkpoint = { position: data.position, publication: scope.generation, seek };
      }
    };
    job.complete = (data) => {
      if (data?.publication !== scope.generation || data.seekId !== seek?.commandId) return job.lost();
      completion.resolve({ ...data, seek });
    };
    const controls = {
      completion: completion.promise,
      checkpoint: () => checkpoint,
      async execute(operation, current) {
        if (
          !current() ||
          !job.released ||
          operation.publication !== scope.generation ||
          operation.roomId !== scope.roomId
        )
          return;
        const { commandId, revision, action, position, playing } = operation;
        try {
          const reply = await job.call('control', { commandId, revision, action, position, playing });
          if (current() && reply?.commandId === commandId) return { ...reply, operation };
        } catch {
          onLoss();
        }
      },
      acknowledgeSeek(operation) {
        seek = operation;
        checkpoint = undefined;
        void job.call('ack', operation.commandId).catch(() => onLoss());
      },
    };
    return {
      prepared,
      controls,
      credentialsCurrent: signer.credentialsCurrent,
      credentialRemainingMs: signer.credentialRemainingMs,
      renewPublisher: (stop) => signer.renewPublisher(stop, (token) => job.call('renew', token, 5000)),
      bind(role, current) {
        const binding = {
          proof: randomUUID(),
          receiverId: randomUUID(),
          scope,
          rtc: signer.audience(role, current),
          ...(aspect && { displayAspect: aspect }),
        };
        bindings.set(binding, role);
        return binding;
      },
      verify: (role, binding, proof) => bindings.get(binding) === role && binding.proof === proof,
      renewAudience(role, binding, current) {
        if (bindings.get(binding) !== role) return;
        return (binding.rtc.token = signer.renewAudience(binding.rtc.uid, current));
      },
      async release(permit) {
        await prepared;
        if (dispatched || permit.scope !== scope || !permit.isCurrent() || !job.current()) return;
        const budget = remaining();
        if (budget <= 0 || !permit.dispatch()) return;
        dispatched = true;
        const result = await job.call('release', { budget }, budget);
        if (!result?.accepted || !permit.isCurrent() || !job.current()) return;
        job.released = true;
        return { scope, openingGapUs: result.openingGapUs };
      },
      retirementConfirmed: job.confirmed,
      retire: (exact, save) => exact === scope && job.stop(save),
      reconcileClose: (exact, save) => exact === scope && job.stop(save),
      resourcesClosed: () => job.closed,
    };
  }
  return {
    importer,
    stage,
    prepare,
    connect,
    attach,
    close() {
      if (!server) return;
      for (const socket of server.clients) socket.terminate();
      server.close();
    },
  };
}
