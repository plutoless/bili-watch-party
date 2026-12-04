import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const invitationLifetime = 30 * 60_000;
const tokenPattern = /^[a-f0-9]{64}$/;
const newToken = () => randomBytes(32).toString('hex');
const digest = token => createHash('sha256').update(token).digest('hex');

export function openAdmission(db, now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS invitations (
      roomId TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
      token TEXT NOT NULL,
      expiresAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS visitors (
      id TEXT PRIMARY KEY,
      roomId TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      tokenHash TEXT NOT NULL,
      approved INTEGER NOT NULL DEFAULT 0,
      UNIQUE (roomId, tokenHash)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS visitor_seat ON visitors(roomId) WHERE approved = 1;
  `);
  const invitation = db.prepare('SELECT token, expiresAt FROM invitations WHERE roomId = ? AND expiresAt > ?');
  const seat = db.prepare('SELECT 1 FROM visitors WHERE roomId = ? AND approved = 1');
  const pending = db.prepare('SELECT id FROM visitors WHERE roomId = ? AND approved = 0 ORDER BY rowid');
  const removePending = db.prepare('DELETE FROM visitors WHERE roomId = ? AND approved = 0');
  const removeInvitation = db.prepare('DELETE FROM invitations WHERE roomId = ?');
  const insertInvitation = db.prepare('INSERT INTO invitations VALUES (?, ?, ?)');
  const insertRequest = db.prepare('INSERT INTO visitors (id, roomId, tokenHash) VALUES (?, ?, ?)');
  const visitor = db.prepare('SELECT id, approved FROM visitors WHERE roomId = ? AND tokenHash = ?');
  const approve = db.prepare('UPDATE visitors SET approved = 1 WHERE roomId = ? AND id = ?');
  const removeExpiredPending = db.prepare(`
    DELETE FROM visitors WHERE approved = 0 AND roomId IN (SELECT roomId FROM invitations WHERE expiresAt <= ?)
  `);
  const removeExpiredInvitations = db.prepare('DELETE FROM invitations WHERE expiresAt <= ?');

  function member(roomId, token) {
    return tokenPattern.test(token ?? '') ? visitor.get(roomId, digest(token)) : undefined;
  }

  function state(roomId, token) {
    const request = member(roomId, token);
    if (request?.approved) return { state: 'approved' };
    if (!request || !invitation.get(roomId, now())) return { state: 'expired' };
    if (seat.get(roomId)) return { state: 'full' };
    return { state: 'pending', requestId: request.id };
  }

  function createInvitation(roomId) {
    insertInvitation.run(roomId, newToken(), now() + invitationLifetime);
  }

  return {
    createInvitation,
    hostView(roomId) {
      const current = invitation.get(roomId, now());
      const occupied = Boolean(seat.get(roomId));
      return {
        invitation: current ?? null,
        occupied,
        requests: current && !occupied ? pending.all(roomId) : [],
      };
    },
    changeInvitation(roomId, action) {
      db.exec('BEGIN');
      try {
        removeInvitation.run(roomId);
        removePending.run(roomId);
        if (action === 'generate') createInvitation(roomId);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    state,
    request(roomId, token, visitorToken) {
      const existing = state(roomId, visitorToken);
      if (existing.state !== 'expired') return existing;
      const current = invitation.get(roomId, now());
      if (!current || typeof token !== 'string' || !tokenPattern.test(token) ||
          !timingSafeEqual(Buffer.from(current.token), Buffer.from(token))) {
        return { state: 'expired' };
      }
      if (seat.get(roomId)) return { state: 'full' };
      const requestId = randomUUID();
      const newVisitorToken = newToken();
      insertRequest.run(requestId, roomId, digest(newVisitorToken));
      return { state: 'pending', requestId, visitorToken: newVisitorToken };
    },
    approve(roomId, requestId) {
      if (seat.get(roomId) || !invitation.get(roomId, now())) return false;
      return approve.run(roomId, requestId).changes === 1;
    },
    isApproved(roomId, token) {
      return member(roomId, token)?.approved === 1;
    },
    sweep() {
      const cutoff = now();
      removeExpiredPending.run(cutoff);
      removeExpiredInvitations.run(cutoff);
    },
  };
}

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
