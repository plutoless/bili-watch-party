import { closeSync, constants, fstatSync, lstatSync, openSync, unlinkSync, writeFileSync } from 'node:fs';

const sameInode = (a, b) => a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino;

// The child inherits only a read descriptor. No credential bytes are written until unlink is confirmed.
export function withPublisherInput(file, bytes, handoff) {
  if (bytes.length > 4096) throw new Error('Native publisher input exceeds FD 7 bound');
  const big = { bigint: true };
  let writer, reader, child;
  let step = 'create', failed, removal = 'not-owned', closeUnconfirmed = false;
  function removeOwned() {
    const own = fstatSync(writer, big);
    if (own.nlink === 0n) return;
    if (!sameInode(own, lstatSync(file, big))) throw new Error('Unconfirmed native input identity');
    unlinkSync(file);
    if (fstatSync(writer, big).nlink !== 0n) throw new Error('Unconfirmed native input removal');
  }
  function close(fd) {
    if (fd === undefined) return;
    try { closeSync(fd); }
    catch { closeUnconfirmed = true; }
  }
  try {
    writer = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    removal = 'unconfirmed';
    step = 'identity';
    const owned = fstatSync(writer, big);
    if (!sameInode(owned, lstatSync(file, big))) throw new Error('Unconfirmed native input identity');
    step = 'open-read';
    reader = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    step = 'identity';
    if (!sameInode(owned, fstatSync(reader, big))) throw new Error('Unconfirmed native input identity');
    step = 'unlink';
    removeOwned();
    removal = 'confirmed';
    step = 'write';
    writeFileSync(writer, bytes);
    if (fstatSync(reader, big).size !== BigInt(bytes.length)) throw new Error('Incomplete native input write');
    step = 'close-write';
    const ownedWriter = writer;
    writer = undefined;
    close(ownedWriter);
    if (closeUnconfirmed) throw new Error('Unconfirmed native writer close');
    step = 'handoff';
    child = handoff(reader);
  } catch {
    failed = step;
  } finally {
    if (removal === 'unconfirmed') {
      try {
        removeOwned();
        removal = 'confirmed';
      } catch { /* Leave an unknown or replaced path for the exact owner. */ }
    }
    close(writer);
    close(reader);
  }
  if (failed || closeUnconfirmed) {
    // Report custody without discarding an acquired child.
    process.emitWarning('Private publisher FD custody: ' + (failed ?? 'close-read') +
      '; unlink ' + removal + '; close ' + (closeUnconfirmed ? 'unconfirmed' : 'confirmed'));
  }
  if (failed) throw new Error('Private publisher input setup failed');
  return child;
}
