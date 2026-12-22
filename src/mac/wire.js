// A connection is one session. No pending call or receipt crosses a reconnect.
export function connection(send, handle) {
  const pending = new Map();
  let sequence = 0,
    last = 0,
    closed = false;
  function call(job, op, data, wait = 10000) {
    return new Promise((resolve, reject) => {
      if (closed) throw new Error('Publisher disconnected');
      const id = ++sequence;
      const timer = wait && setTimeout(() => finish(false), wait);
      function finish(ok, value) {
        clearTimeout(timer);
        pending.delete(id);
        if (ok) resolve(value);
        else reject(new Error('Mac request unconfirmed'));
      }
      pending.set(id, { job, op, finish });
      try {
        send({ id, job, op, data });
      } catch {
        finish(false);
      }
    });
  }
  async function receive(message) {
    const { job, id, op, data, reply, value, failed } = message;
    if (closed || typeof job !== 'string' || job.length > 80) return;
    if (reply !== undefined) {
      const item = pending.get(reply);
      if (item?.job === job) item.finish(!failed, value);
      return;
    }
    if (!Number.isSafeInteger(id) || id <= last || typeof op !== 'string') return;
    last = id;
    let result;
    try {
      result = { value: await handle(job, op, data) };
    } catch {
      result = { failed: true };
    }
    if (!closed) send({ job, reply: id, ...result });
  }
  function close() {
    closed = true;
    for (const item of pending.values()) item.finish(false);
  }
  function cancel(job, op) {
    for (const item of pending.values()) if (item.job === job && item.op === op) item.finish(false);
  }
  return { call, receive, close, cancel };
}
