import fs from 'node:fs';
import path from 'node:path';

/**
 * Checks that the server can create files next to its configuration database, and explains what
 * is wrong if not. Without it, SQLite only says "unable to open database file".
 */
export function checkDataDir(dbPath: string): void {
  if (dbPath === ':memory:') return;
  const dir = path.dirname(path.resolve(dbPath));
  const probe = path.join(dir, `.write-test-${process.pid}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(probe, '');
    fs.rmSync(probe);
    // An existing database file must be writable too (one left behind by another user).
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (fs.existsSync(file)) fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK);
    }
  } catch (err) {
    throw new Error(describe(dir, err), { cause: err });
  }
}

function describe(dir: string, err: unknown): string {
  const who = typeof process.getuid === 'function' ? `uid ${process.getuid()}, gid ${process.getgid?.()}` : 'this user';
  let owner = 'does not exist';
  try {
    const s = fs.statSync(dir);
    owner = `owned by uid ${s.uid}, gid ${s.gid}, mode ${(s.mode & 0o777).toString(8)}`;
  } catch {
    // Keep "does not exist".
  }
  return [
    `Cannot write to the data directory ${dir} (${(err as NodeJS.ErrnoException).code ?? String(err)}).`,
    `The server runs as ${who}; the directory is ${owner}.`,
    'In Docker: start the container as root (the image switches to the "node" user, uid 1000, by itself',
    'after fixing the owner), or make the mounted folder writable for uid 1000: sudo chown -R 1000:1000 ./data',
  ].join('\n');
}
