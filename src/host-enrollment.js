import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const hash = value => createHash('sha256').update(value).digest('hex');
const opaqueToken = () => randomBytes(32).toString('base64url');
const hasTokenFormat = token => typeof token === 'string' && /^[\w-]{43}$/.test(token);

export function openHostEnrollment(dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dataDir, 'host-enrollment.sqlite'), { timeout: 5000 });
  db.exec('CREATE TABLE IF NOT EXISTS credentials (digest TEXT PRIMARY KEY, enrollUntil INTEGER)');
  return {
    issue(now = Date.now()) {
      const token = opaqueToken();
      db.prepare('DELETE FROM credentials WHERE enrollUntil <= ?').run(now);
      db.prepare('INSERT INTO credentials VALUES (?, ?)').run(hash(token), now + 15 * 60_000);
      return token;
    },
    redeem(token, now) {
      if (!hasTokenFormat(token)) return null;
      const device = opaqueToken();
      const result = db.prepare('UPDATE credentials SET digest = ?, enrollUntil = NULL WHERE digest = ? AND enrollUntil > ?')
        .run(hash(device), hash(token), now);
      return result.changes === 1 ? device : null;
    },
    enrolled(device) {
      return hasTokenFormat(device) && !!db.prepare('SELECT 1 FROM credentials WHERE digest = ? AND enrollUntil IS NULL').get(hash(device));
    },
    close() { db.close(); },
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const origin = process.env.WEB_ORIGIN || process.env.PUBLIC_ORIGIN || 'http://127.0.0.1:' + (process.env.PORT || 3000);
  const store = openHostEnrollment(process.env.DATA_DIR || join(homedir(), '.bili-watch-party'));
  try {
    console.log(origin + '/#host-enrollment=' + store.issue());
  } finally {
    store.close();
  }
}
