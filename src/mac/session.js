function check(ok) {
  if (!ok) throw new Error('Stale Mac command');
}

export function workerSession({ call, stage, prepare, clock, receipts = new Map() }) {
  const jobs = new Map();
  function retire(job, save) {
    if (job.retiring) return job.retiring;
    job.retiring = (async () => {
      clearInterval(job.timer);
      if (!save) job.stop.abort();
      try {
        await job.download.catch(() => {});
        let receipt = true;
        if (job.native) {
          receipt = await job.native.retire(job.scope, save);
          if (!receipt) receipt = await job.native.reconcileClose(job.scope, save);
        }
        return receipt;
      } finally {
        job.stop.abort();
        jobs.delete(job.id);
        await job.file?.close();
      }
    })();
    receipts.set(job.id, job.retiring);
    return job.retiring;
  }

  async function handle(id, op, data) {
    if (op === 'stage') {
      check(!jobs.has(id) && !receipts.has(id));
      const stop = new AbortController();
      const job = { id, stop, commands: new Map(), sequence: 0 };
      jobs.set(id, job);
      job.current = () => !stop.signal.aborted && Date.now() < job.until && clock() < job.deadline;
      job.loss = (error) => {
        if (job.retiring) return;
        const code = ['unsupported-source', 'decoder-refused', 'rtc-connection-interrupted'].includes(error?.code)
          ? error.code
          : undefined;
        const reason =
          typeof error?.reason === 'string' && /^[a-z-]{1,32}$/.test(error.reason) ? error.reason : undefined;
        void call(id, 'lost', { code, reason }).catch(() => {});
        void retire(job, false).catch(() => {});
      };
      job.heartbeat = async () => {
        const wall = Date.now(),
          start = clock();
        check((await call(id, 'lease', null, 4500)) === true && Date.now() - wall < 5000 && clock() - start < 5000);
        if (job.until) check(job.current() && !job.retiring);
        job.until = wall + 6000;
        job.deadline = start + 6000;
        job.native?.heartbeat?.();
        const position = job.native?.controls?.checkpoint?.();
        if (Number.isFinite(position) && !job.pendingSeek) {
          await call(
            id,
            'checkpoint',
            { position, seekId: job.seekId, publication: job.scope.generation, sequence: ++job.sequence },
            4000,
          );
        }
      };
      job.download = (async () => {
        await job.heartbeat();
        stop.signal.throwIfAborted();
        let pending = false;
        job.timer = setInterval(() => {
          if (!job.current()) return job.loss();
          if (pending) return;
          pending = true;
          void job
            .heartbeat()
            .catch(job.loss)
            .finally(() => {
              pending = false;
            });
        }, 2000);
        job.file = await stage({
          size: data.size,
          digest: data.digest,
          signal: stop.signal,
          read: () => call(id, 'read'),
          progress: (bytes) => {
            void call(id, 'progress', bytes).catch(job.loss);
          },
        });
        check(job.current());
        // This precedes the VPS starting its opening budget. A delayed
        // prepare or release can only shorten the local window.
        job.stagedAt = clock();
        return true;
      })();
      return job.download;
    }
    const job = jobs.get(id);
    if (op === 'forget') return receipts.delete(id);
    if (op === 'retire') return job ? retire(job, data === true) : (receipts.get(id) ?? false);
    check(job?.file && job.current() && !job.retiring);
    if (op === 'prepare') {
      check(!job.native && data.budget > 0 && data.budget <= 10000);
      job.scope = data.scope;
      job.expiresAt = job.stagedAt + data.budget;
      check(clock() < job.expiresAt);
      job.native = prepare({
        ...data,
        path: job.file.path,
        signal: job.stop.signal,
        onStage: (step) => {
          void call(id, 'opening', step).catch(job.loss);
        },
        until: () => job.until,
        deadline: () => job.deadline,
        current: job.current,
        onLoss: job.loss,
        expiresAt: job.expiresAt,
      });
      await job.native.prepared;
      check(job.current() && clock() < job.expiresAt);
      return { ready: true, aspect: job.native.aspect?.() };
    }
    const { native, scope } = job;
    check(native);
    if (op === 'release') {
      check(!job.sent && data.budget > 0);
      job.sent = true;
      const expiresAt = Math.min(job.expiresAt, clock() + data.budget);
      const current = () => job.current() && !job.retiring && (job.released || clock() < expiresAt);
      const receipt = await native.release({
        scope,
        source: job.file.path,
        expiresAt,
        isCurrent: current,
        dispatch: current,
      });
      check(receipt?.scope === scope && current() && native.controls);
      job.released = true;
      void native.controls.completion
        .then((result) => {
          if (!job.retiring && job.current()) {
            if (!result) return job.loss();
            const { publication, outcome, reason, position, seek } = result;
            return call(id, 'complete', { publication, outcome, reason, position, seekId: seek?.commandId });
          }
        })
        .catch(job.loss);
      return { accepted: true, openingGapUs: receipt.openingGapUs };
    }
    check(job.released);
    if (op === 'renew') return native.renew(data);
    if (op === 'ack') {
      check(job.pendingSeek?.commandId === data);
      native.controls.acknowledgeSeek(job.pendingSeek);
      job.pendingSeek = undefined;
      job.seekId = data;
      return true;
    }
    check(
      op === 'control' && typeof data.commandId === 'string' && ['pause', 'play', 'seek'].includes(data.action),
    );
    const key = JSON.stringify(data);
    const prior = job.commands.get(data.commandId);
    if (prior) {
      check(prior.key === key);
      return prior.answer;
    }
    check(!job.busy && !job.pendingSeek);
    job.busy = true;
    const operation = { ...data, roomId: scope.roomId, publication: scope.generation };
    const answer = (async () => {
      try {
        const receipt = await native.controls.execute(operation, job.current);
        check(receipt.operation === operation && job.current());
        if (receipt.outcome === 'applied' && operation.action === 'seek') job.pendingSeek = operation;
        const { outcome, position, playing, retained } = receipt;
        return { commandId: data.commandId, outcome, position, playing, retained };
      } finally {
        job.busy = false;
      }
    })();
    job.commands.set(data.commandId, { key, answer });
    return answer;
  }
  return { handle, close: () => Promise.allSettled([...jobs.values()].map((job) => retire(job, false))) };
}
