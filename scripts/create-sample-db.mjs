// Creates the sample SQLite database (samples/sample.sql): node scripts/create-sample-db.mjs [file]
// Refuses to overwrite an existing file.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.resolve(process.argv[2] ?? path.join(root, 'apps/server/data/sample.db'));
if (fs.existsSync(file)) {
  console.error(`${file} exists already; delete it first to create it again.`);
  process.exit(1);
}
fs.mkdirSync(path.dirname(file), { recursive: true });
const db = new Database(file);
db.exec(fs.readFileSync(path.join(root, 'samples/sample.sql'), 'utf8'));
db.close();
console.log(`Created ${file}`);
