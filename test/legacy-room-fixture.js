import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openAdmission } from '../src/admission.js';
import { parseSource } from '../src/importer.js';

// Compatibility tests start from a room that predates persistent pairing.
export async function legacyRoom(dataDir, url, now, hostRequest) {
  const { bvid, part } = parseSource(url);
  const db = new DatabaseSync(join(dataDir, 'rooms.sqlite'));
  let id;
  let created;
  try {
    id = db.prepare('SELECT id FROM rooms WHERE bvid = ? AND part = ?').get(bvid, part)?.id;
    created = !id;
    if (created) {
      id = randomUUID();
      db.prepare("INSERT INTO rooms (id, bvid, part, status, error) VALUES (?, ?, ?, 'failed', 'interrupted')")
        .run(id, bvid, part);
      openAdmission(db, now).createInvitation(id);
    }
  } finally {
    db.close();
  }
  const path = '/api/rooms/' + id;
  const response = created ? await hostRequest(path + '/retry', { attempt: 1 }) : await hostRequest(path);
  if (!response.ok) throw new Error('Could not open legacy room fixture: ' + response.status);
  return [created ? 201 : 200, await response.json()];
}
