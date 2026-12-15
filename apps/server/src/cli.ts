import { randomBytes } from 'node:crypto';
import type { AppConfig } from './config';
import { openConfigDb } from './db';
import { deleteAdminSessions } from './auth/sessions';
import { firstAdmin, setAdminPassword } from './services/admins';

/**
 * Maintenance commands, run instead of the server: `node index.js <command>`.
 * Returns false when argv names no command (start the server then).
 */
export async function runCli(argv: string[], config: AppConfig): Promise<boolean> {
  const [command] = argv;
  if (command === undefined) return false;
  if (command !== 'reset-admin-password') {
    console.error(`Unknown command "${command}". Commands: reset-admin-password`);
    process.exitCode = 2;
    return true;
  }
  const db = openConfigDb(config.configDbPath);
  try {
    const admin = firstAdmin(db);
    if (!admin) {
      console.error('No admin account exists yet: open the web UI to create one.');
      process.exitCode = 1;
      return true;
    }
    const password = randomBytes(12).toString('base64url');
    await setAdminPassword(db, admin.id, password);
    deleteAdminSessions(db, admin.id);
    console.log(`New password of admin "${admin.username}": ${password}`);
    console.log('All its sessions were signed out. Change the password after signing in.');
  } finally {
    db.$client.close();
  }
  return true;
}
