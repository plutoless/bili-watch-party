import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const invitationLifetime = 30 * 60_000;
const tokenPattern = /^[a-f0-9]{64}$/;
const newToken = () => randomBytes(32).toString('hex');
const digest = token => createHash('sha256').update(token).digest('hex');

export function openPairing(db, now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pairing (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      invitation TEXT,
      expiresAt INTEGER NOT NULL,
      requestId TEXT,
      tokenHash TEXT,
      approved INTEGER NOT NULL DEFAULT 0
    );
  `);
  const read = db.prepare('SELECT * FROM pairing WHERE singleton = 1');
  const generate = db.prepare('REPLACE INTO pairing (singleton, invitation, expiresAt) VALUES (1, ?, ?)');
  const redeem = db.prepare(`
    UPDATE pairing SET invitation = NULL, requestId = ?, tokenHash = ? WHERE singleton = 1
  `);
  const approve = db.prepare(`
    UPDATE pairing SET approved = 1 WHERE singleton = 1 AND requestId = ? AND approved = 0 AND expiresAt > ?
  `);
  const revoke = db.prepare('DELETE FROM pairing WHERE singleton = 1');
  const approved = db.prepare('SELECT requestId FROM pairing WHERE singleton = 1 AND approved = 1');
  const active = () => approved.get()?.requestId;

  function current() {
    const state = read.get();
    return state && (state.approved || state.expiresAt > now()) ? state : null;
  }

  function member(token) {
    const state = current();
    return state?.tokenHash && tokenPattern.test(token ?? '') && state.tokenHash === digest(token) ? state : null;
  }

  return {
    active,
    requestId: () => current()?.requestId,
    guest(token) {
      const state = member(token);
      return state ? { state: state.approved ? 'paired' : 'pending', requestId: state.requestId } : { state: 'unpaired' };
    },
    identity(token) {
      const state = member(token);
      return state?.approved ? state.requestId : null;
    },
    hostView() {
      const state = current();
      if (!state) return { state: 'unpaired' };
      if (state.approved) return { state: 'paired' };
      if (state.requestId) return { state: 'pending', requestId: state.requestId };
      return { state: 'invited', token: state.invitation, expiresAt: state.expiresAt };
    },
    generate() {
      if (active()) return false;
      generate.run(newToken(), now() + invitationLifetime);
      return true;
    },
    redeem(invitation, attemptId) {
      if (typeof invitation !== 'string' || !tokenPattern.test(invitation)) return null;
      // The browser saves its random attempt ID before submitting, so a lost
      // response can be retried without rotating another tab's credential.
      const token = digest(`pairing:${invitation}:${attemptId}`);
      const existing = member(token);
      if (existing) return { requestId: existing.requestId, token };
      const state = current();
      if (!state?.invitation ||
          !timingSafeEqual(Buffer.from(state.invitation), Buffer.from(invitation))) return null;
      const requestId = randomUUID();
      redeem.run(requestId, digest(token));
      return { requestId, token };
    },
    approve: id => approve.run(id, now()).changes === 1,
    revoke: () => revoke.run(),
  };
}
