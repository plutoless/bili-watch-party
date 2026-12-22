import { resumeWindowMs } from './room-opening.js';

const pageSize = 30;

export function openChat(db, now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS room_messages (
      roomId TEXT NOT NULL REFERENCES paired_rooms(id) ON DELETE CASCADE,
      id INTEGER NOT NULL, role TEXT NOT NULL, clientId TEXT NOT NULL,
      text TEXT NOT NULL, sent INTEGER NOT NULL,
      PRIMARY KEY(roomId, id), UNIQUE(roomId, role, clientId)
    );
    CREATE INDEX IF NOT EXISTS chat_rate ON room_messages(roomId, role, sent);
    CREATE TRIGGER IF NOT EXISTS close_chat AFTER INSERT ON paired_room_terminals
      BEGIN DELETE FROM room_messages WHERE roomId = NEW.roomId; END;
    CREATE TRIGGER IF NOT EXISTS expire_chat AFTER UPDATE OF status ON paired_rooms WHEN NEW.status = 'expired'
      BEGIN DELETE FROM room_messages WHERE roomId = NEW.id; END;
  `);
  const sweep = db.prepare(`DELETE FROM room_messages WHERE roomId IN (
    SELECT id FROM paired_rooms WHERE firstPlaybackUntil <= ? OR status='expired'
    UNION SELECT roomId FROM parked_rooms WHERE stoppedAt <= ?
    UNION SELECT roomId FROM paired_room_terminals)`);
  function clean() {
    const time = now();
    sweep.run(time, time - resumeWindowMs);
  }
  const remove = db.prepare('DELETE FROM room_messages WHERE roomId=?');
  const find = db.prepare('SELECT text FROM room_messages WHERE roomId=? AND role=? AND clientId=?');
  const rate = db.prepare('SELECT count(*) AS count FROM room_messages WHERE roomId=? AND role=? AND sent>?');
  const insert = db.prepare(`INSERT INTO room_messages SELECT ?,coalesce(max(id),0)+1,?,?,?,?
    FROM room_messages WHERE roomId=?`);
  const select = 'SELECT id,role,text,clientId FROM room_messages WHERE roomId=? AND id ';
  const previous = db.prepare(select + '< ? ORDER BY id DESC LIMIT ?');
  const next = db.prepare(select + '> ? ORDER BY id LIMIT ?');
  return {
    clean,
    clear: id => remove.run(id),
    exchange(id, role, { clientId, text, before, after }) {
      if ([before, after].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0)) ||
          before !== undefined && after !== undefined) return { status: 400 };
      if (clientId !== undefined) {
        if (typeof text !== 'string' || !text.trim() || [...text].length > 500 || text.includes('\0')) return { status: 400 };
        const prior = find.get(id, role, clientId);
        if (prior && prior.text !== text) return { status: 400 };
        if (!prior) {
          const time = now();
          if (rate.get(id, role, time - 1000).count >= 6) return { status: 429 };
          insert.run(id, role, clientId, text, time, id);
        }
      }
      const forward = after !== undefined;
      const messages = (forward ? next : previous).all(id, after ?? before ?? Number.MAX_SAFE_INTEGER, pageSize + 1);
      const more = messages.length > pageSize;
      if (more) messages.pop();
      if (!forward) messages.reverse();
      return { status: 200, body: { messages, older: !forward && more, newer: forward && more } };
    },
  };
}
