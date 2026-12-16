import { randomUUID } from 'node:crypto';
import type { ExecuteValues, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { TrackedTableInfo, TrackingInfo, TrackingState } from '@sync-link/protocol';
import { DialectError, META_PREFIX, type ChangeSummary, type TableRef } from '../types';
import { bindable, errno, quote } from './sql';

/**
 * Change tracking in a MySQL or MariaDB database that other applications write to.
 *
 * Objects, in the meta database (DB_META_SCHEMA, else the target database itself) except the triggers:
 * - `_sl_meta` (key, value): installation id, version of these objects, pruned version
 * - `_sl_state` (one row): the change counter; its row lock orders the numbering of changes
 * - `_sl_tables`: the tracked tables
 * - per tracked table `_sl_log_<key>` (what the triggers write: one row per change, unnumbered)
 *   and `_sl_track_<key>` (one row per changed row: key columns, version, deleted, origin, time);
 *   on the table itself the triggers `_sl_ins_<key>`, `_sl_upd_<key>`, `_sl_del_<key>`
 *
 * The triggers never wait for sync-link and never make another application's write fail: they
 * only append a row to the table's log (an auto-increment key, so writers do not meet each other
 * there). sync-link numbers logged changes before it reads them (`assignVersions`), under the
 * `_sl_state` lock, moving them into the tracking table. It only sees committed log rows
 * (READ COMMITTED), so versions follow the order in which changes became visible, and a device
 * that read up to version n never misses a change that commits later with a smaller number.
 *
 * Triggers run with the rights of their definer (sync-link's database user): other applications'
 * users need no rights on sync-link's tables.
 *
 * Origin: sync-link sets the user variable @sync_link_origin on its own connection for the time
 * of a write transaction; every other connection records NULL.
 *
 * TRUNCATE TABLE runs no triggers: devices keep the rows until they load the table again
 * (repairing the table's tracking makes them).
 */

/** Version of the objects above; changing them needs an upgrade step in `ensureBase`. */
export const OBJECTS_VERSION = 1;

/** The user variable that holds the origin of sync-link's write transactions. */
export const ORIGIN_VARIABLE = '@sync_link_origin';

/**
 * A table that is gone: DDL is not transactional in MySQL, so a read can meet a tracking table that
 * a repair (installTracking) dropped a moment ago. Readers skip it; the repair gives the table a new
 * sinceVersion anyway.
 */
export const missingTable = (err: unknown) => errno(err) === 1146;

/** Log rows numbered per statement. */
const ASSIGN_CHUNK = 5000;

type Db = PoolConnection;

export interface Meta {
  /** The database of sync-link's tables. */
  db: string;
  /** The target database (where the tracked tables and the triggers are). */
  target: string;
  /** Whether the meta database is a database of its own (DB_META_SCHEMA). */
  separate: boolean;
}

/** A sync-link table, qualified with the meta database. */
export const obj = (m: Meta, name: string) => `${quote(m.db)}.${quote(name)}`;
/** A table of the target database. */
export const target = (m: Meta, name: string) => `${quote(m.target)}.${quote(name)}`;

/** A DATETIME(6) as the driver returns it ("YYYY-MM-DD HH:MM:SS.ffffff", UTC) as ISO 8601 with milliseconds. */
export const isoTime = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const [date, time = '00:00:00'] = v.split(' ');
  const [hms, fraction = ''] = time.split('.');
  return `${date}T${hms}.${fraction.padEnd(3, '0').slice(0, 3)}Z`;
};

export const names = (key: string) => ({
  log: `${META_PREFIX}log_${key}`,
  track: `${META_PREFIX}track_${key}`,
  insert: `${META_PREFIX}ins_${key}`,
  update: `${META_PREFIX}upd_${key}`,
  delete: `${META_PREFIX}del_${key}`,
});

/**
 * Runs a statement: with values as a prepared statement (the server binds them; the driver's own
 * escaping would break under NO_BACKSLASH_ESCAPES), without on the text protocol (DDL cannot be prepared).
 */
async function statement<R extends RowDataPacket[] | ResultSetHeader>(db: Db, sql: string, values: unknown[]): Promise<R> {
  const [result] = values.length > 0 ? await db.execute<R>(sql, values.map(bindable) as ExecuteValues[]) : await db.query<R>(sql);
  return result;
}
export async function rows<T>(db: Db, sql: string, values: unknown[] = []): Promise<T[]> {
  return (await statement<RowDataPacket[]>(db, sql, values)) as T[];
}
export async function run(db: Db, sql: string, values: unknown[] = []): Promise<ResultSetHeader> {
  return statement<ResultSetHeader>(db, sql, values);
}

interface RegistryRow {
  table_name: string;
  track_key: string;
  key_columns: string;
  since_version: bigint | null;
  installed_at: string;
}

export async function exists(db: Db, m: Meta, name: string, database = m.db): Promise<boolean> {
  return (await rows(db, 'SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [database, name])).length > 0;
}

interface KeyColumn {
  name: string;
  type: string;
  charset: string | null;
  collation: string | null;
}

/**
 * A table's primary key column names in key order; null if the table does not exist. (Every
 * handshake asks: MariaDB answers information_schema queries quickly only when each names one
 * table, and joins of them are slow.)
 */
export async function primaryKeyNames(db: Db, m: Meta, table: string): Promise<{ name: string; columns: string[] } | null> {
  const found = await rows<{ name: string }>(
    db,
    `SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'`,
    [m.target, table],
  );
  const t = found[0];
  if (!t) return null;
  const columns = await rows<{ name: string }>(
    db,
    `SELECT COLUMN_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = 'PRIMARY' ORDER BY SEQ_IN_INDEX`,
    [m.target, t.name],
  );
  return { name: t.name, columns: columns.map((c) => c.name) };
}

/** A table's primary key columns in key order, with their types as MySQL writes them; null if the table does not exist. */
export async function primaryKey(db: Db, m: Meta, table: string): Promise<{ name: string; columns: KeyColumn[] } | null> {
  const pk = await primaryKeyNames(db, m, table);
  if (!pk) return null;
  const columns = await rows<KeyColumn>(
    db,
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
    [m.target, pk.name],
  );
  return { name: pk.name, columns: pk.columns.map((name) => columns.find((c) => c.name.toLowerCase() === name.toLowerCase())!) };
}

/** The trigger bodies, as information_schema.TRIGGERS.ACTION_STATEMENT keeps them. */
export function triggerBodies(m: Meta, key: string, pk: string[]): { insert: string; update: string; delete: string } {
  const log = obj(m, names(key).log);
  const record = (row: 'OLD' | 'NEW', deleted: boolean) =>
    `INSERT INTO ${log} (${pk.map(quote).join(', ')}, \`_sl_deleted\`, \`_sl_origin\`, \`_sl_changed_at\`) ` +
    `VALUES (${pk.map((c) => `${row}.${quote(c)}`).join(', ')}, ${deleted ? 1 : 0}, LEFT(${ORIGIN_VARIABLE}, 255), UTC_TIMESTAMP(6))`;
  const sameKey = pk.map((c) => `OLD.${quote(c)} <=> NEW.${quote(c)}`).join(' AND ');
  return {
    insert: record('NEW', false),
    // A changed key: the old key is deleted, the new one changed.
    update: `BEGIN\n  IF NOT (${sameKey}) THEN\n    ${record('OLD', true)};\n  END IF;\n  ${record('NEW', false)};\nEND`,
    delete: record('OLD', true),
  };
}

/** Serializes sync-link's own DDL (two servers, or install and a first push, at the same time). DDL commits on its own in MySQL. */
export async function withSetupLock<T>(db: Db, m: Meta, work: () => Promise<T>): Promise<T> {
  const name = `sync-link setup ${m.db}`.slice(0, 64);
  const got = (await rows<{ got: number | null }>(db, 'SELECT GET_LOCK(?, 30) AS got', [name]))[0]?.got;
  if (Number(got) !== 1) throw new DialectError('db_unavailable', 'Another sync-link server is changing the change tracking objects; try again.');
  try {
    return await work();
  } finally {
    await run(db, 'DO RELEASE_LOCK(?)', [name]).catch(() => undefined);
  }
}

const TABLE_OPTIONS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin';

/** Creates (or completes) the meta database and the base objects. Under the setup lock. */
export async function ensureBase(db: Db, m: Meta) {
  let createdDatabase = false;
  if (m.separate && (await rows(db, 'SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [m.db])).length === 0) {
    await run(db, `CREATE DATABASE ${quote(m.db)} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
    createdDatabase = true;
  }
  await run(db, `CREATE TABLE IF NOT EXISTS ${obj(m, '_sl_meta')} (\`key\` VARCHAR(64) NOT NULL PRIMARY KEY, \`value\` TEXT NOT NULL) ${TABLE_OPTIONS}`);
  const installed = Number((await rows<{ value: string }>(db, `SELECT \`value\` FROM ${obj(m, '_sl_meta')} WHERE \`key\` = 'objects_version'`))[0]?.value ?? 0);
  if (installed > OBJECTS_VERSION) {
    throw new DialectError('db_unavailable', `sync-link's objects in the database are of a newer sync-link version (${installed}); update sync-link.`);
  }
  await run(db, `CREATE TABLE IF NOT EXISTS ${obj(m, '_sl_state')} (\`id\` INT NOT NULL PRIMARY KEY, \`version\` BIGINT NOT NULL) ${TABLE_OPTIONS}`);
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS ${obj(m, '_sl_tables')} (\`table_name\` VARCHAR(64) NOT NULL PRIMARY KEY, \`track_key\` VARCHAR(64) NOT NULL UNIQUE, ` +
      `\`key_columns\` TEXT NOT NULL, \`since_version\` BIGINT NULL, \`installed_at\` VARCHAR(32) NOT NULL) ${TABLE_OPTIONS}`,
  );
  await ensureWriteObjects(db, m);
  // Versions never go back: a lost counter row starts after every recorded version.
  await run(db, `INSERT IGNORE INTO ${obj(m, '_sl_state')} (\`id\`, \`version\`) VALUES (1, ?)`, [await highestRecorded(db, m)]);
  const set = `INSERT IGNORE INTO ${obj(m, '_sl_meta')} (\`key\`, \`value\`) VALUES (?, ?)`;
  await run(db, set, ['installation_id', randomUUID()]);
  await run(db, set, ['installed_at', new Date().toISOString()]);
  if (createdDatabase) await run(db, set, ['created_schema', 'yes']);
  await run(db, `INSERT INTO ${obj(m, '_sl_meta')} (\`key\`, \`value\`) VALUES ('objects_version', ?) ON DUPLICATE KEY UPDATE \`value\` = ?`, [
    String(OBJECTS_VERSION),
    String(OBJECTS_VERSION),
  ]);
}

/** The tables of write sessions: applied batches and the keys given to rows inserted with temporary keys. */
export async function ensureWriteObjects(db: Db, m: Meta) {
  if (m.separate) await run(db, `CREATE DATABASE IF NOT EXISTS ${quote(m.db)} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS ${obj(m, '_sl_batches')} (\`device\` VARCHAR(100) NOT NULL, \`batch_id\` VARCHAR(100) NOT NULL, \`result\` LONGTEXT NOT NULL, ` +
      `\`applied_at\` VARCHAR(32) NOT NULL, PRIMARY KEY (\`device\`, \`batch_id\`)) ${TABLE_OPTIONS}`,
  );
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS ${obj(m, '_sl_keys')} (\`device\` VARCHAR(100) NOT NULL, \`table_name\` VARCHAR(130) NOT NULL, \`temporary\` VARCHAR(100) NOT NULL, ` +
      `\`key\` TEXT NOT NULL, \`created_at\` VARCHAR(32) NOT NULL, PRIMARY KEY (\`device\`, \`table_name\`, \`temporary\`)) ${TABLE_OPTIONS}`,
  );
}

/** The highest version in use: recorded changes, and the versions tables were installed at. */
async function highestRecorded(db: Db, m: Meta): Promise<number> {
  let highest = Number((await rows<{ v: bigint | null }>(db, `SELECT MAX(\`since_version\`) AS v FROM ${obj(m, '_sl_tables')}`))[0]?.v ?? 0);
  for (const key of await trackKeys(db, m)) {
    const v = (await rows<{ v: bigint | null }>(db, `SELECT MAX(\`_sl_version\`) AS v FROM ${obj(m, names(key).track)}`))[0]?.v;
    highest = Math.max(highest, Number(v ?? 0));
  }
  return highest;
}

/** Keys of the registered tables whose log and tracking tables exist. */
async function trackKeys(db: Db, m: Meta): Promise<string[]> {
  const registry = await rows<{ track_key: string }>(db, `SELECT \`track_key\` FROM ${obj(m, '_sl_tables')} ORDER BY \`track_key\``);
  const present = new Set(
    (await rows<{ name: string }>(db, `SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME LIKE '!_sl!_%' ESCAPE '!'`, [m.db])).map((r) =>
      r.name.toLowerCase(),
    ),
  );
  return registry
    .map((r) => r.track_key)
    .filter((k) => present.has(names(k).log.toLowerCase()) && present.has(names(k).track.toLowerCase()));
}

/** Runs `work` in a transaction; READ COMMITTED: sync-link's reads of its logs lock nothing other writers need. */
async function transaction<T>(db: Db, work: () => Promise<T>, isolation = 'READ COMMITTED'): Promise<T> {
  await run(db, `SET TRANSACTION ISOLATION LEVEL ${isolation}`);
  await run(db, 'START TRANSACTION');
  try {
    const result = await work();
    await run(db, 'COMMIT');
    return result;
  } catch (err) {
    await run(db, 'ROLLBACK').catch(() => undefined);
    throw err;
  }
}

/**
 * Numbers the changes logged and committed since the last call: moves them from the tables' logs
 * into their tracking tables (the latest change of a row wins). Changes of transactions still
 * running are not visible yet; they get their numbers once committed. Only writes sync-link's own tables.
 */
export async function assignVersions(db: Db, m: Meta): Promise<void> {
  try {
    await numberChanges(db, m);
  } catch (err) {
    // A log dropped meanwhile (repair): numbered next time.
    if (!missingTable(err)) throw err;
  }
}

async function numberChanges(db: Db, m: Meta): Promise<void> {
  if (!(await exists(db, m, '_sl_state')) || !(await exists(db, m, '_sl_tables'))) return;
  const keys = await trackKeys(db, m);
  if (keys.length === 0) return;
  const pending = await rows<{ p: number }>(db, `SELECT ${keys.map((k) => `EXISTS (SELECT 1 FROM ${obj(m, names(k).log)})`).join(' OR ')} AS p`);
  if (!Number(pending[0]?.p)) return;
  const registry = new Map(
    (await rows<RegistryRow>(db, `SELECT * FROM ${obj(m, '_sl_tables')}`)).map((r) => [r.track_key, JSON.parse(r.key_columns) as string[]] as const),
  );
  await transaction(db, async () => {
    const state = await rows<{ version: bigint }>(db, `SELECT \`version\` FROM ${obj(m, '_sl_state')} WHERE \`id\` = 1 FOR UPDATE`);
    if (!state[0]) return;
    let version = Number(state[0].version);
    for (const key of keys) {
      const pk = registry.get(key);
      if (!pk) continue;
      const n = names(key);
      const log = obj(m, n.log);
      const track = obj(m, n.track);
      for (;;) {
        const seqs = (await rows<{ seq: bigint }>(db, `SELECT \`seq\` FROM ${log} ORDER BY \`seq\` LIMIT ${ASSIGN_CHUNK}`)).map((r) => String(r.seq));
        if (seqs.length === 0) break;
        const list = seqs.join(', ');
        const cols = pk.map(quote);
        const fields = ['_sl_version', '_sl_deleted', '_sl_origin', '_sl_changed_at'].map(quote);
        // The latest logged change of each row, numbered in log order.
        await run(
          db,
          `INSERT INTO ${track} (${[...cols, ...fields].join(', ')}) ` +
            `SELECT * FROM (SELECT ${cols.map((c) => `l.${c}`).join(', ')}, ${version} + ROW_NUMBER() OVER (ORDER BY l.\`seq\`) AS \`_sl_version\`, ` +
            `l.\`_sl_deleted\`, l.\`_sl_origin\`, l.\`_sl_changed_at\` FROM ${log} l JOIN (` +
            `SELECT MAX(\`seq\`) AS \`seq\` FROM ${log} WHERE \`seq\` IN (${list}) GROUP BY ${cols.join(', ')}) latest ON latest.\`seq\` = l.\`seq\`) AS \`n\` ` +
            `ON DUPLICATE KEY UPDATE ${fields.map((f) => `${f} = \`n\`.${f}`).join(', ')}`,
        );
        const highest = (await rows<{ v: bigint | null }>(db, `SELECT MAX(\`_sl_version\`) AS v FROM ${track}`))[0]?.v;
        version = Math.max(version, Number(highest ?? 0));
        await run(db, `DELETE FROM ${log} WHERE \`seq\` IN (${list})`);
        if (seqs.length < ASSIGN_CHUNK) break;
      }
    }
    await run(db, `UPDATE ${obj(m, '_sl_state')} SET \`version\` = GREATEST(\`version\`, ?) WHERE \`id\` = 1`, [version]);
  });
}

/** Takes the next version for something other than a change (a table's installation). */
async function nextVersion(db: Db, m: Meta): Promise<number> {
  return transaction(db, async () => {
    const v = Number((await rows<{ version: bigint }>(db, `SELECT \`version\` FROM ${obj(m, '_sl_state')} WHERE \`id\` = 1 FOR UPDATE`))[0]?.version ?? 0) + 1;
    await run(db, `UPDATE ${obj(m, '_sl_state')} SET \`version\` = ? WHERE \`id\` = 1`, [v]);
    return v;
  });
}

/** A key for a table's objects: its name as an identifier (MySQL names have at most 64 characters), lower case, made unique. */
async function freeKey(db: Db, m: Meta, table: string): Promise<string> {
  const base = table
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .slice(0, 40);
  for (let i = 1; ; i++) {
    const key = i === 1 ? base : `${base}_${i}`;
    const n = names(key);
    const used =
      (await rows(db, `SELECT 1 FROM ${obj(m, '_sl_tables')} WHERE LOWER(\`track_key\`) = ?`, [key])).length > 0 ||
      (await rows(db, `SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND LOWER(TABLE_NAME) IN (?, ?)`, [m.db, n.log, n.track])).length > 0 ||
      (await rows(db, `SELECT 1 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND LOWER(TRIGGER_NAME) IN (?, ?, ?)`, [m.target, n.insert, n.update, n.delete]))
        .length > 0;
    if (!used) return key;
  }
}

async function dropObjects(db: Db, m: Meta, key: string) {
  const n = names(key);
  // Triggers first: no application write may meet a trigger whose log is gone.
  for (const trigger of [n.insert, n.update, n.delete]) await run(db, `DROP TRIGGER IF EXISTS ${target(m, trigger)}`);
  await run(db, `DROP TABLE IF EXISTS ${obj(m, n.log)}`);
  await run(db, `DROP TABLE IF EXISTS ${obj(m, n.track)}`);
}

const columnDefinition = (c: KeyColumn) =>
  `${quote(c.name)} ${c.type}${c.charset ? ` CHARACTER SET ${c.charset}` : ''}${c.collation ? ` COLLATE ${c.collation}` : ''} NOT NULL`;

export async function installTracking(db: Db, m: Meta, table: TableRef) {
  if (table.name.toLowerCase().startsWith(META_PREFIX)) throw new DialectError('table_missing', `${table.name} is one of sync-link's own tables`);
  if (table.schema !== null && table.schema !== m.target) throw new DialectError('table_missing', `Only tables of the database ${m.target} can be tracked`);
  await withSetupLock(db, m, async () => {
    const pk = await primaryKey(db, m, table.name);
    if (!pk) throw new DialectError('table_missing', `Table ${table.name} does not exist`);
    if (pk.columns.length === 0) throw new DialectError('no_primary_key', `Table ${table.name} has no primary key, so its rows cannot be identified`);
    if (pk.columns.some((c) => c.name.toLowerCase().startsWith(META_PREFIX))) {
      throw new DialectError('no_primary_key', `The primary key of ${table.name} has a column starting with ${META_PREFIX}, which sync-link reserves`);
    }
    await ensureBase(db, m);
    const existing = (await rows<RegistryRow>(db, `SELECT * FROM ${obj(m, '_sl_tables')} WHERE \`table_name\` = ?`, [pk.name]))[0];
    const key = existing?.track_key ?? (await freeKey(db, m, pk.name));
    await dropObjects(db, m, key);

    const n = names(key);
    const keyNames = pk.columns.map((c) => c.name);
    const keyColumns = pk.columns.map(columnDefinition).join(', ');
    const fields = '`_sl_deleted` TINYINT(1) NOT NULL, `_sl_origin` VARCHAR(255) NULL, `_sl_changed_at` DATETIME(6) NOT NULL';
    await run(db, `CREATE TABLE ${obj(m, n.log)} (\`seq\` BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY, ${keyColumns}, ${fields}) ${TABLE_OPTIONS}`);
    await run(
      db,
      `CREATE TABLE ${obj(m, n.track)} (${keyColumns}, \`_sl_version\` BIGINT NOT NULL, ${fields}, ` +
        `PRIMARY KEY (${keyNames.map(quote).join(', ')}), KEY \`_sl_version\` (\`_sl_version\`)) ${TABLE_OPTIONS}`,
    );
    const bodies = triggerBodies(m, key, keyNames);
    await run(db, `CREATE TRIGGER ${target(m, n.insert)} AFTER INSERT ON ${target(m, pk.name)} FOR EACH ROW ${bodies.insert}`);
    await run(db, `CREATE TRIGGER ${target(m, n.update)} AFTER UPDATE ON ${target(m, pk.name)} FOR EACH ROW ${bodies.update}`);
    await run(db, `CREATE TRIGGER ${target(m, n.delete)} AFTER DELETE ON ${target(m, pk.name)} FOR EACH ROW ${bodies.delete}`);

    // Every (re)installation gets a version of its own: devices see from `sinceVersion` that changes
    // may have been missed (writes while the triggers were missing) and load the table again.
    const version = await nextVersion(db, m);
    await run(
      db,
      `INSERT INTO ${obj(m, '_sl_tables')} (\`table_name\`, \`track_key\`, \`key_columns\`, \`since_version\`, \`installed_at\`) VALUES (?, ?, ?, ?, ?) ` +
        `ON DUPLICATE KEY UPDATE \`track_key\` = ?, \`key_columns\` = ?, \`since_version\` = ?, \`installed_at\` = ?`,
      (() => {
        const v = [key, JSON.stringify(keyNames), version, new Date().toISOString()];
        return [pk.name, ...v, ...v];
      })(),
    );
  });
}

export async function uninstallTracking(db: Db, m: Meta, table: TableRef) {
  if (!(await exists(db, m, '_sl_tables'))) return;
  await withSetupLock(db, m, async () => {
    const row = (await rows<RegistryRow>(db, `SELECT * FROM ${obj(m, '_sl_tables')} WHERE \`table_name\` = ?`, [table.name]))[0];
    if (!row) return;
    await dropObjects(db, m, row.track_key);
    await run(db, `DELETE FROM ${obj(m, '_sl_tables')} WHERE \`table_name\` = ?`, [row.table_name]);
  });
}

/** Drops every sync-link object: triggers first, so no application write ever meets a half-removed setup. */
export async function removeTracking(db: Db, m: Meta) {
  await withSetupLock(db, m, async () => {
    // sync-link's triggers: named _sl_..., writing to a log in the meta database.
    const triggers = await rows<{ name: string; body: string }>(db, 
      `SELECT TRIGGER_NAME AS name, ACTION_STATEMENT AS body FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME LIKE '!_sl!_%' ESCAPE '!'`,
      [m.target],
    );
    for (const t of triggers) {
      if (t.body.includes(`${quote(m.db)}.\`${META_PREFIX}log_`)) await run(db, `DROP TRIGGER IF EXISTS ${target(m, t.name)}`);
    }
    const created = (await exists(db, m, '_sl_meta')) ? (await rows(db, `SELECT 1 FROM ${obj(m, '_sl_meta')} WHERE \`key\` = 'created_schema'`)).length > 0 : false;
    const tables = await rows<{ name: string }>(db, 
      `SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME LIKE '!_sl!_%' ESCAPE '!' AND TABLE_TYPE = 'BASE TABLE'`,
      [m.db],
    );
    for (const t of tables) await run(db, `DROP TABLE IF EXISTS ${obj(m, t.name)}`);
    if (created && m.separate) {
      const left = await rows(db, 'SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? LIMIT 1', [m.db]);
      if (left.length === 0) await run(db, `DROP DATABASE IF EXISTS ${quote(m.db)}`);
    }
  });
}

export async function trackingStatus(db: Db, m: Meta): Promise<TrackingInfo> {
  if (!(await exists(db, m, '_sl_meta'))) {
    return { installed: false, installationId: null, version: null, objectsVersion: null, prunedVersion: 0, problem: null, tables: [] };
  }
  await assignVersions(db, m);
  const meta = new Map((await rows<{ key: string; value: string }>(db, `SELECT \`key\`, \`value\` FROM ${obj(m, '_sl_meta')}`)).map((r) => [r.key, r.value]));
  const stateRow = (await exists(db, m, '_sl_state'))
    ? (await rows<{ version: bigint }>(db, `SELECT \`version\` FROM ${obj(m, '_sl_state')} WHERE \`id\` = 1`))[0]
    : undefined;
  const version = stateRow ? Number(stateRow.version) : undefined;
  const objectsVersion = Number(meta.get('objects_version') ?? 0);
  let problem: string | null = null;
  if (objectsVersion > OBJECTS_VERSION) problem = `sync-link's objects are of a newer sync-link version (${objectsVersion}).`;
  else if (version === undefined) problem = 'The change counter (_sl_state) is missing: changes are not numbered. Repairing a table creates it again.';

  const registered = await exists(db, m, '_sl_tables');
  if (!problem && !registered) problem = 'The list of tracked tables (_sl_tables) is missing.';
  const registry = registered ? await rows<RegistryRow>(db, `SELECT * FROM ${obj(m, '_sl_tables')} ORDER BY \`table_name\``) : [];

  const tables: TrackedTableInfo[] = [];
  for (const r of registry) {
    const keyColumns = JSON.parse(r.key_columns) as string[];
    const n = names(r.track_key);
    const pk = await primaryKeyNames(db, m, r.table_name);
    const tracked = (await exists(db, m, n.track)) && (await exists(db, m, n.log));
    let state: TrackingState = 'ok';
    if (!pk) state = 'table_missing';
    else if (JSON.stringify(pk.columns) !== r.key_columns) state = 'key_changed';
    else if (!tracked || !(await triggersIntact(db, m, pk.name, r.track_key, keyColumns))) state = 'triggers_missing';
    let lastChangeAt: string | null = null;
    let deletedRows = 0;
    if (tracked) {
      const s = (await rows<{ last: string | null; deleted: unknown }>(db, `SELECT MAX(\`_sl_changed_at\`) AS last, SUM(\`_sl_deleted\`) AS deleted FROM ${obj(m, n.track)}`))[0];
      lastChangeAt = isoTime(s?.last);
      deletedRows = Number(s?.deleted ?? 0);
    }
    const sinceVersion = r.since_version === null ? -1 : Number(r.since_version);
    tables.push({ schema: null, name: r.table_name, state, keyColumns, sinceVersion, installedAt: r.installed_at, lastChangeAt, deletedRows });
  }

  const prunedVersion = Number(meta.get('pruned_version') ?? 0);
  return { installed: true, installationId: meta.get('installation_id') ?? null, version: version ?? null, objectsVersion, prunedVersion, problem, tables };
}

/** The three triggers on the table, with the expected bodies. */
async function triggersIntact(db: Db, m: Meta, table: string, key: string, pk: string[]): Promise<boolean> {
  const n = names(key);
  const bodies = triggerBodies(m, key, pk);
  const found = await rows<{ name: string; event: string; tbl: string; body: string }>(db, 
    `SELECT TRIGGER_NAME AS name, EVENT_MANIPULATION AS event, EVENT_OBJECT_TABLE AS tbl, ACTION_STATEMENT AS body
     FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND EVENT_OBJECT_TABLE = ? AND TRIGGER_NAME IN (?, ?, ?)`,
    [m.target, table, n.insert, n.update, n.delete],
  );
  const expect = [
    [n.insert, 'INSERT', bodies.insert],
    [n.update, 'UPDATE', bodies.update],
    [n.delete, 'DELETE', bodies.delete],
  ] as const;
  return expect.every(([name, event, body]) => found.some((t) => t.name === name && t.event === event && t.tbl === table && t.body === body));
}

/**
 * Removes recorded deletes up to `upTo` from every tracking table and notes the version in
 * _sl_meta (pruned_version only grows). Only sync-link's own tables are written.
 */
export async function pruneDeleted(db: Db, m: Meta, upTo: number): Promise<number> {
  if (!(await exists(db, m, '_sl_meta')) || !(await exists(db, m, '_sl_tables'))) return 0;
  const keys = await trackKeys(db, m);
  return transaction(db, async () => {
    let removed = 0;
    for (const k of keys) {
      removed += (await run(db, `DELETE FROM ${obj(m, names(k).track)} WHERE \`_sl_deleted\` = 1 AND \`_sl_version\` <= ?`, [upTo])).affectedRows;
    }
    const current = Number((await rows<{ value: string }>(db, `SELECT \`value\` FROM ${obj(m, '_sl_meta')} WHERE \`key\` = 'pruned_version' FOR UPDATE`))[0]?.value ?? 0);
    if (upTo > current) {
      await run(db, `INSERT INTO ${obj(m, '_sl_meta')} (\`key\`, \`value\`) VALUES ('pruned_version', ?) ON DUPLICATE KEY UPDATE \`value\` = ?`, [String(upTo), String(upTo)]);
    }
    return removed;
  });
}

/** The counter, and which tracked tables changed after a version by whom (at most 100 origins per table). */
export async function changedSince(db: Db, m: Meta, after: number): Promise<ChangeSummary> {
  if (!(await exists(db, m, '_sl_state')) || !(await exists(db, m, '_sl_meta'))) return { version: null, installationId: null, tables: [] };
  await assignVersions(db, m);
  const v = (await rows<{ version: bigint }>(db, `SELECT \`version\` FROM ${obj(m, '_sl_state')} WHERE \`id\` = 1`))[0]?.version;
  const version = v === undefined ? null : Number(v);
  const installationId = (await rows<{ value: string }>(db, `SELECT \`value\` FROM ${obj(m, '_sl_meta')} WHERE \`key\` = 'installation_id'`))[0]?.value ?? null;
  const tables: ChangeSummary['tables'] = [];
  if (version !== null && version > after && (await exists(db, m, '_sl_tables'))) {
    const registry = await rows<{ table_name: string; track_key: string }>(db, `SELECT \`table_name\`, \`track_key\` FROM ${obj(m, '_sl_tables')}`);
    for (const r of registry) {
      const track = names(r.track_key).track;
      if (!(await exists(db, m, track))) continue;
      let origins: (string | null)[];
      try {
        origins = (await rows<{ o: string | null }>(db, `SELECT DISTINCT \`_sl_origin\` AS o FROM ${obj(m, track)} WHERE \`_sl_version\` > ? LIMIT 100`, [after])).map((x) => x.o);
      } catch (err) {
        if (missingTable(err)) continue;
        throw err;
      }
      if (origins.length > 0) tables.push({ table: { schema: null, name: r.table_name }, origins });
    }
  }
  return { version, installationId, tables };
}

/** The tracking table of a registered table, or null. */
export async function trackOf(db: Db, m: Meta, table: TableRef): Promise<string | null> {
  if (!(await exists(db, m, '_sl_tables'))) return null;
  const key = (await rows<{ track_key: string }>(db, `SELECT \`track_key\` FROM ${obj(m, '_sl_tables')} WHERE \`table_name\` = ?`, [table.name]))[0]?.track_key;
  if (key === undefined || !(await exists(db, m, names(key).track))) return null;
  return obj(m, names(key).track);
}
