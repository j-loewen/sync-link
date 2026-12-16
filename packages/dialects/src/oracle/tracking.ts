import { createHash, randomUUID } from 'node:crypto';
import oracledb from 'oracledb';
import type { TrackedTableInfo, TrackingInfo, TrackingState } from '@sync-link/protocol';
import { DialectError, META_PREFIX, type ChangeSummary, type TableRef } from '../types';
import { errno, messageOf, missingTable, quote, quoteStored, shown, stored, values, type ColumnTypes, type Db } from './sql';
import { oracleDeclaration, valueKind, type OracleColumnType } from './types';

/**
 * Change tracking in an Oracle database that other applications write to.
 *
 * Objects, all in the meta schema (DB_META_SCHEMA, or the connecting user's own schema):
 * - `_sl_meta` (key, value): installation id, version of these objects, pruned version
 * - `_sl_state` (one row): the change counter; its row lock orders the numbering of changes
 * - `_sl_tables`: the tracked tables; `_sl_log_seq`: the sequence that orders logged changes
 * - `_sl_origin`: a global temporary table (rows until the transaction ends) that holds the
 *   origin of sync-link's own write transactions
 * - `_sl_locks`: rows sync-link locks to serialize its setup and repeated batches
 * - per tracked table `_sl_log_<key>` (what the trigger writes: one row per changed row,
 *   unnumbered), `_sl_track_<key>` (one row per changed row: key columns, version, deleted,
 *   origin, time) and the trigger `_sl_trg_<key>` (a compound trigger on the table, owned by the
 *   meta schema: it runs with its owner's rights, so the applications need no grants)
 *
 * The trigger never waits for sync-link and never makes another application's write fail: it only
 * appends rows to the table's log (keys from a sequence: writers do not meet each other there; the
 * log's key columns are wider than the table's, so a widened key column still fits). sync-link
 * numbers logged changes before it reads them (`assignVersions`), under the `_sl_state` row lock,
 * moving them into the tracking table. Oracle's readers only see committed rows, so changes of
 * transactions still running are numbered once they commit: versions follow the order in which
 * changes became visible.
 *
 * Origin: sync-link inserts it into `_sl_origin` at the start of a write transaction; the trigger
 * reads it once per statement. Other sessions have no row there and record NULL.
 *
 * Oracle's DDL commits at once, so installing is done in steps (a crash in between leaves a state
 * that a repair completes), serialized by a lock on a `_sl_locks` row held by another session.
 *
 * Not seen by the trigger, so devices keep the old rows until they load the table again
 * (repairing the table's tracking makes them): TRUNCATE, partition maintenance (DROP/TRUNCATE/
 * EXCHANGE PARTITION) and direct-path loads with triggers disabled.
 */

/** Version of the objects above; changing them needs an upgrade step in `ensureBase`. */
export const OBJECTS_VERSION = 1;

/** Log rows numbered per statement. */
const ASSIGN_CHUNK = 4000;
/** Seconds sync-link waits for its own row locks. */
export const LOCK_WAIT_S = 10;

export interface Meta {
  /** The meta schema's name, as stored (SYNC_LINK). */
  schema: string;
  /** The connection's current schema, as stored: tables without a schema are there (set when connected). */
  defaultSchema: string;
}

/** A sync-link object, qualified with the meta schema. */
export const obj = (m: Meta, name: string) => `${quoteStored(m.schema)}.${quoteStored(name)}`;
/** A table by its stored owner and name. */
export const qualified = (schema: string, name: string) => `${quoteStored(schema)}.${quoteStored(name)}`;
/** A table's owner and name as stored. */
export const located = (m: Meta, t: TableRef) => ({ schema: t.schema === null ? m.defaultSchema : stored(t.schema), name: stored(t.name) });
/** A stored schema as TableRefs show it: null for the connection's own. */
export const shownSchema = (m: Meta, schema: string): string | null => (schema === m.defaultSchema ? null : shown(schema));

/** A TIMESTAMP (UTC) as ISO 8601 with milliseconds and Z; NULL stays NULL. */
export const changedAtExpr = (expr: string) => `NVL2(${expr}, TO_CHAR(${expr}, 'YYYY-MM-DD"T"HH24:MI:SS.FF3') || 'Z', NULL)`;

export const SEQUENCE = `${META_PREFIX}log_seq`;
export const ORIGIN = `${META_PREFIX}origin`;
export const LOCKS = `${META_PREFIX}locks`;
/** The `_sl_locks` row of sync-link's setup; rows 0..255 are for batches. */
export const SETUP_LOCK = -1;
export const BATCH_LOCKS = 256;

export const names = (key: string) => ({
  log: `${META_PREFIX}log_${key}`,
  track: `${META_PREFIX}track_${key}`,
  trigger: `${META_PREFIX}trg_${key}`,
});

interface RegistryRow {
  table_schema: string;
  table_name: string;
  track_key: string;
  key_columns: string;
  since_version: string | null;
  installed_at: string;
}
const REGISTRY_COLUMNS = '"table_schema", "table_name", "track_key", "key_columns", "since_version", "installed_at"';

/** sync-link's objects in the meta schema: name → type and status. */
export async function presentObjects(db: Db, m: Meta): Promise<Map<string, { type: string; status: string }>> {
  const rows = await db.rows<{ name: string; type: string; status: string }>(
    `SELECT object_name AS "name", object_type AS "type", status AS "status" FROM all_objects WHERE owner = :p1 AND object_name LIKE '\\_sl\\_%' ESCAPE '\\'`,
    values(m.schema),
  );
  return new Map(rows.map((r) => [r.name, { type: r.type, status: r.status }]));
}
const hasTable = (present: Map<string, { type: string }>, name: string) => present.get(name)?.type === 'TABLE';

/** Runs DDL, ignoring the errors that say it is done already (or there is nothing to do). */
async function ddl(db: Db, text: string, ignore: number[]) {
  try {
    await db.run(text);
  } catch (err) {
    if (!ignore.includes(errno(err) ?? -1)) throw err;
  }
}

export interface KeyColumn extends OracleColumnType {
  /** As stored. */
  name: string;
  /** DATA_LENGTH (bytes). */
  bytes: number;
}

interface ColumnRow {
  owner?: string;
  table?: string;
  name: string;
  type: string;
  length: string | number | null;
  bytes: string | number | null;
  charUsed: string | null;
  precision: string | number | null;
  scale: string | number | null;
}
const num = (v: string | number | null | undefined) => (v === null || v === undefined ? null : Number(v));
export const toColumnType = (r: ColumnRow): OracleColumnType => ({
  type: r.type,
  length: /RAW/i.test(r.type) ? Number(r.bytes ?? 0) : Number(r.length ?? 0) || Number(r.bytes ?? 0),
  charUsed: r.charUsed ?? null,
  precision: num(r.precision),
  scale: num(r.scale),
});
const COLUMN_FIELDS = (alias: string) =>
  `${alias}.column_name AS "name", ${alias}.data_type AS "type", ${alias}.char_length AS "length", ${alias}.data_length AS "bytes", ${alias}.char_used AS "charUsed", ` +
  `${alias}.data_precision AS "precision", ${alias}.data_scale AS "scale"`;

/** A table's primary key columns in key order with their types; null if the table does not exist. */
export async function primaryKey(db: Db, table: { schema: string; name: string }): Promise<KeyColumn[] | null> {
  const rows = await db.rows<ColumnRow & { found: string; name: string | null }>(
    `SELECT t.table_name AS "found", ${COLUMN_FIELDS('col')}
     FROM all_tables t
     LEFT JOIN all_constraints c ON c.owner = t.owner AND c.table_name = t.table_name AND c.constraint_type = 'P'
     LEFT JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name AND cc.table_name = c.table_name
     LEFT JOIN all_tab_cols col ON col.owner = t.owner AND col.table_name = t.table_name AND col.column_name = cc.column_name
     WHERE t.owner = :p1 AND t.table_name = :p2
     ORDER BY cc.position`,
    values(table.schema, table.name),
  );
  if (rows.length === 0) return null;
  return rows.filter((r) => r.name !== null).map((r) => ({ ...toColumnType(r as ColumnRow), name: r.name!, bytes: Number(r.bytes ?? 0) }));
}

/** The columns of tables (stored owner and name) with their types, by name as shown; empty for a table that is not there. */
export async function columnTypes(db: Db, tables: { schema: string; name: string }[]): Promise<ColumnTypes[]> {
  const out = tables.map((): ColumnTypes => new Map());
  for (let from = 0; from < tables.length; from += 400) {
    const chunk = tables.slice(from, from + 400);
    const list = chunk.map((_, i) => `(:p${2 * i + 1}, :p${2 * i + 2})`).join(', ');
    const rows = await db.rows<ColumnRow>(
      `SELECT owner AS "owner", table_name AS "table", ${COLUMN_FIELDS('c')} FROM all_tab_cols c
       WHERE c.hidden_column = 'NO' AND (c.owner, c.table_name) IN (${list}) ORDER BY c.column_id`,
      values(...chunk.flatMap((t) => [t.schema, t.name])),
    );
    for (const r of rows) {
      chunk.forEach((t, i) => {
        if (t.schema === r.owner && t.name === r.table) out[from + i]!.set(shown(r.name), toColumnType(r));
      });
    }
  }
  return out;
}

/** A key column in the tracking table: the table's own type. */
const trackColumn = (c: KeyColumn) => `${quoteStored(c.name)} ${oracleDeclaration(c)} NOT NULL`;
/** A key column in the log: wide enough for the value even after the table's column was widened. */
function logColumn(c: KeyColumn): string {
  const t = c.type.toUpperCase();
  let declaration: string;
  switch (valueKind(c)) {
    case 'int':
    case 'bigint':
    case 'decimal':
    case 'number':
      declaration = 'NUMBER';
      break;
    case 'timestamp':
      declaration = 'TIMESTAMP(9)';
      break;
    case 'timestamptz':
    case 'timestampltz':
      declaration = 'TIMESTAMP(9) WITH TIME ZONE';
      break;
    default:
      if (t === 'VARCHAR2' || t === 'CHAR') declaration = `VARCHAR2(${Math.max(4000, c.bytes)} BYTE)`;
      else if (t === 'NVARCHAR2' || t === 'NCHAR') declaration = `NVARCHAR2(${Math.max(2000, c.length)})`;
      else if (t === 'RAW') declaration = `RAW(${Math.max(2000, c.length)})`;
      else declaration = oracleDeclaration(c);
  }
  return `${quoteStored(c.name)} ${declaration}`;
}

/**
 * The trigger as sync-link creates it. Its body carries a hash of its text: the tracking status
 * compares it to tell whether the trigger is sync-link's current one.
 */
export function triggerText(m: Meta, key: string, table: { schema: string; name: string }, pk: string[]): { text: string; signature: string } {
  const n = names(key);
  const log = obj(m, n.log);
  const cols = pk.map(quoteStored);
  const insert = (row: 'OLD' | 'NEW', deleted: 0 | 1) =>
    `INSERT INTO ${log} ("_sl_seq", ${cols.join(', ')}, "_sl_deleted", "_sl_origin", "_sl_changed_at") ` +
    `VALUES (${obj(m, SEQUENCE)}.NEXTVAL, ${cols.map((c) => `:${row}.${c}`).join(', ')}, ${deleted}, sl_origin, sl_now);`;
  const body = [
    '  sl_origin VARCHAR2(255 CHAR);',
    '  sl_now TIMESTAMP(3);',
    '  sl_ready BOOLEAN := FALSE;',
    // Not BEFORE STATEMENT: rows deleted by ON DELETE CASCADE come without it.
    '  AFTER EACH ROW IS',
    '  BEGIN',
    '    IF NOT sl_ready THEN',
    `      FOR r IN (SELECT "origin" FROM ${obj(m, ORIGIN)} WHERE ROWNUM = 1) LOOP sl_origin := r."origin"; END LOOP;`,
    '      sl_now := SYS_EXTRACT_UTC(SYSTIMESTAMP);',
    '      sl_ready := TRUE;',
    '    END IF;',
    // Deleted rows, and old keys of rows whose key changed.
    `    IF DELETING OR (UPDATING AND NOT (${cols.map((c) => `:OLD.${c} = :NEW.${c}`).join(' AND ')})) THEN`,
    `      ${insert('OLD', 1)}`,
    '    END IF;',
    '    IF NOT DELETING THEN',
    `      ${insert('NEW', 0)}`,
    '    END IF;',
    '  END AFTER EACH ROW;',
    'END;',
  ];
  const head = [`CREATE OR REPLACE TRIGGER ${obj(m, n.trigger)}`, `FOR INSERT OR UPDATE OR DELETE ON ${qualified(table.schema, table.name)}`, 'COMPOUND TRIGGER'];
  const signature = `sync-link:${createHash('sha1').update([...head, ...body].join('\n')).digest('hex')}`;
  const comment = `  -- sync-link change tracking (docs/databases.md): logs the keys of changed rows. ${signature}`;
  return { text: [...head, comment, ...body].join('\n'), signature };
}

/** The `_sl_locks` table and its rows (in a transaction of its own: commits). */
export async function ensureLocks(db: Db, m: Meta) {
  await ddl(db, `CREATE TABLE ${obj(m, LOCKS)} ("id" NUMBER(9) NOT NULL PRIMARY KEY)`, [955]);
  const count = Number((await db.rows<{ n: string }>(`SELECT COUNT(*) AS "n" FROM ${obj(m, LOCKS)}`))[0]?.n ?? 0);
  if (count < BATCH_LOCKS + 1) {
    try {
      await db.run(
        `INSERT INTO ${obj(m, LOCKS)} ("id") SELECT n FROM (SELECT LEVEL - 2 AS n FROM dual CONNECT BY LEVEL <= ${BATCH_LOCKS + 1}) WHERE n NOT IN (SELECT "id" FROM ${obj(m, LOCKS)})`,
      );
    } catch (err) {
      // Another server inserted them meanwhile.
      if (errno(err) !== 1) throw err;
    }
  }
  await db.connection.commit();
}

/** Creates (or completes) the base objects. Commits (Oracle's DDL does). */
export async function ensureBase(db: Db, m: Meta) {
  const present = await presentObjects(db, m);
  const create = async (name: string, text: string) => {
    if (!present.has(name)) await ddl(db, text, [955]);
  };
  await create('_sl_meta', `CREATE TABLE ${obj(m, '_sl_meta')} ("key" VARCHAR2(64 CHAR) NOT NULL PRIMARY KEY, "value" VARCHAR2(4000 CHAR))`);
  const installed = Number((await db.rows<{ value: string }>(`SELECT "value" AS "value" FROM ${obj(m, '_sl_meta')} WHERE "key" = 'objects_version'`))[0]?.value ?? 0);
  if (installed > OBJECTS_VERSION) {
    throw new DialectError('db_unavailable', `sync-link's objects in the database are of a newer sync-link version (${installed}); update sync-link.`);
  }
  await create('_sl_state', `CREATE TABLE ${obj(m, '_sl_state')} ("id" NUMBER(9) NOT NULL PRIMARY KEY, "version" NUMBER(19) NOT NULL)`);
  await create(
    '_sl_tables',
    `CREATE TABLE ${obj(m, '_sl_tables')} ("table_schema" VARCHAR2(128 BYTE) NOT NULL, "table_name" VARCHAR2(128 BYTE) NOT NULL, ` +
      `"track_key" VARCHAR2(128 BYTE) NOT NULL UNIQUE, "key_columns" VARCHAR2(4000 BYTE) NOT NULL, "since_version" NUMBER(19), ` +
      `"installed_at" VARCHAR2(32 CHAR) NOT NULL, PRIMARY KEY ("table_schema", "table_name"))`,
  );
  // ORDER: on RAC, numbers in the order they are drawn on every instance (the latest change of a
  // row is the one with the highest number); a single instance gives them in order anyway.
  await create(SEQUENCE, `CREATE SEQUENCE ${obj(m, SEQUENCE)} START WITH 1 CACHE 1000 ORDER`);
  await ensureWriteObjects(db, m, present);
  // Versions never go back: a lost counter row starts after every recorded version.
  if ((await db.rows(`SELECT 1 AS "x" FROM ${obj(m, '_sl_state')} WHERE "id" = 1`)).length === 0) {
    await db.run(`INSERT INTO ${obj(m, '_sl_state')} ("id", "version") VALUES (1, :p1)`, values(await highestRecorded(db, m)));
  }
  const set = (key: string, value: string) =>
    db.run(`INSERT INTO ${obj(m, '_sl_meta')} ("key", "value") SELECT :p1, :p2 FROM dual WHERE NOT EXISTS (SELECT 1 FROM ${obj(m, '_sl_meta')} WHERE "key" = :p1)`, values(key, value));
  await set('installation_id', randomUUID());
  await set('installed_at', new Date().toISOString());
  await db.run(`UPDATE ${obj(m, '_sl_meta')} SET "value" = :p2 WHERE "key" = :p1`, values('objects_version', String(OBJECTS_VERSION)));
  await set('objects_version', String(OBJECTS_VERSION));
  await db.connection.commit();
}

/** The objects of write sessions: applied batches, keys given to rows inserted with temporary keys, the origin, the batch locks. */
export async function ensureWriteObjects(db: Db, m: Meta, known?: Map<string, unknown>) {
  const present = known ?? (await presentObjects(db, m));
  const create = async (name: string, text: string) => {
    if (!present.has(name)) await ddl(db, text, [955]);
  };
  await create(
    '_sl_batches',
    `CREATE TABLE ${obj(m, '_sl_batches')} ("device" VARCHAR2(100 CHAR) NOT NULL, "batch_id" VARCHAR2(100 CHAR) NOT NULL, ` +
      `"result" CLOB NOT NULL, "applied_at" VARCHAR2(32 CHAR) NOT NULL, PRIMARY KEY ("device", "batch_id"))`,
  );
  await create(
    '_sl_keys',
    `CREATE TABLE ${obj(m, '_sl_keys')} ("device" VARCHAR2(100 CHAR) NOT NULL, "table_name" VARCHAR2(300 CHAR) NOT NULL, ` +
      `"temporary" VARCHAR2(100 CHAR) NOT NULL, "key" VARCHAR2(4000 CHAR) NOT NULL, "created_at" VARCHAR2(32 CHAR) NOT NULL, ` +
      `PRIMARY KEY ("device", "table_name", "temporary"))`,
  );
  await create(ORIGIN, `CREATE GLOBAL TEMPORARY TABLE ${obj(m, ORIGIN)} ("origin" VARCHAR2(255 CHAR)) ON COMMIT DELETE ROWS`);
  if (!present.has(LOCKS)) await ensureLocks(db, m);
}

/** The highest version in use: recorded changes, and the versions tables were installed at. */
async function highestRecorded(db: Db, m: Meta): Promise<number> {
  let highest = Number((await db.rows<{ v: string | null }>(`SELECT MAX("since_version") AS "v" FROM ${obj(m, '_sl_tables')}`))[0]?.v ?? 0);
  const present = await presentObjects(db, m);
  for (const r of await db.rows<{ k: string }>(`SELECT "track_key" AS "k" FROM ${obj(m, '_sl_tables')}`)) {
    if (!hasTable(present, names(r.k).track)) continue;
    const v = (await db.rows<{ v: string | null }>(`SELECT MAX("_sl_version") AS "v" FROM ${obj(m, names(r.k).track)}`))[0]?.v;
    highest = Math.max(highest, Number(v ?? 0));
  }
  return highest;
}

/** Registered tables whose log and tracking tables are there (one query). */
const REGISTERED_SQL = (m: Meta) =>
  `SELECT r."track_key" AS "k", r."key_columns" AS "cols" FROM ${obj(m, '_sl_tables')} r
   WHERE (SELECT COUNT(*) FROM all_objects o WHERE o.owner = :p1 AND o.object_type = 'TABLE'
          AND o.object_name IN ('${META_PREFIX}log_' || r."track_key", '${META_PREFIX}track_' || r."track_key")) = 2
   ORDER BY r."track_key"`;

/**
 * Numbers the changes logged and committed since the last call: moves them from the tables' logs
 * into their tracking tables (the latest change of a row wins). Only committed log rows are
 * visible; changes of transactions still running get their numbers once committed. Only writes
 * sync-link's own tables. One PL/SQL block (one round trip) after the registry is read; the
 * caller commits.
 */
export async function assignVersions(db: Db, m: Meta): Promise<void> {
  let registry: { k: string; cols: string }[];
  try {
    registry = await db.rows(REGISTERED_SQL(m), values(m.schema));
  } catch (err) {
    if (missingTable(err)) return;
    throw err;
  }
  if (registry.length === 0) return;
  try {
    await db.run(assignBlock(m, registry));
  } catch (err) {
    // A repair dropped a log meanwhile: nothing was numbered; the next call does it.
    if (missingTable(err)) return;
    throw err;
  }
}

function assignBlock(m: Meta, registry: { k: string; cols: string }[]): string {
  const state = obj(m, '_sl_state');
  // Names no column of the tables uses (in SQL a column's name wins over a PL/SQL variable's).
  const lines = [
    'DECLARE',
    '  sl_v$ NUMBER;',
    '  sl_n$ NUMBER;',
    '  sl_seqs$ SYS.ODCINUMBERLIST;',
    'BEGIN',
    `  SELECT COUNT(*) INTO sl_n$ FROM dual WHERE ${registry.map((r) => `EXISTS (SELECT 1 FROM ${obj(m, names(r.k).log)})`).join(' OR ')};`,
    '  IF sl_n$ = 0 THEN RETURN; END IF;',
    // A lost counter row: nothing is numbered (the status reports it; installing recreates it).
    `  BEGIN SELECT "version" INTO sl_v$ FROM ${state} WHERE "id" = 1 FOR UPDATE WAIT ${LOCK_WAIT_S};`,
    '  EXCEPTION WHEN NO_DATA_FOUND THEN RETURN; END;',
  ];
  const fields = ['"_sl_deleted"', '"_sl_origin"', '"_sl_changed_at"'];
  for (const r of registry) {
    const pk = (JSON.parse(r.cols) as string[]).map(quote);
    const n = names(r.k);
    const log = obj(m, n.log);
    const track = obj(m, n.track);
    const all = [...pk, '"_sl_version"', ...fields];
    lines.push(
      '  LOOP',
      `    SELECT "_sl_seq" BULK COLLECT INTO sl_seqs$ FROM (SELECT "_sl_seq" FROM ${log} ORDER BY "_sl_seq") WHERE ROWNUM <= ${ASSIGN_CHUNK};`,
      '    EXIT WHEN sl_seqs$.COUNT = 0;',
      `    MERGE INTO ${track} sl_t USING (`,
      `      SELECT ${[...pk, ...fields].join(', ')}, sl_v$ + ROW_NUMBER() OVER (ORDER BY "_sl_seq") AS "_sl_version" FROM (`,
      `        SELECT sl_l.*, ROW_NUMBER() OVER (PARTITION BY ${pk.map((c) => `sl_l.${c}`).join(', ')} ORDER BY sl_l."_sl_seq" DESC) AS "_sl_rn"`,
      `        FROM ${log} sl_l WHERE sl_l."_sl_seq" IN (SELECT COLUMN_VALUE FROM TABLE(sl_seqs$))`,
      '      ) WHERE "_sl_rn" = 1',
      `    ) sl_s ON (${pk.map((c) => `sl_t.${c} = sl_s.${c}`).join(' AND ')})`,
      `    WHEN MATCHED THEN UPDATE SET sl_t."_sl_version" = sl_s."_sl_version", ${fields.map((f) => `sl_t.${f} = sl_s.${f}`).join(', ')}`,
      `    WHEN NOT MATCHED THEN INSERT (${all.join(', ')}) VALUES (${all.map((c) => `sl_s.${c}`).join(', ')});`,
      '    sl_v$ := sl_v$ + SQL%ROWCOUNT;',
      `    DELETE FROM ${log} WHERE "_sl_seq" IN (SELECT COLUMN_VALUE FROM TABLE(sl_seqs$));`,
      `    EXIT WHEN sl_seqs$.COUNT < ${ASSIGN_CHUNK};`,
      '  END LOOP;',
    );
  }
  lines.push(`  UPDATE ${state} SET "version" = sl_v$ WHERE "id" = 1;`, 'END;');
  return lines.join('\n');
}

/** Takes the next version for something other than a change (a table's installation). */
async function nextVersion(db: Db, m: Meta): Promise<number> {
  const { out } = await db.call<{ v: string[] }>(`UPDATE ${obj(m, '_sl_state')} SET "version" = "version" + 1 WHERE "id" = 1 RETURNING TO_CHAR("version") INTO :v`, {
    v: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 40 },
  });
  return Number(out.v?.[0] ?? 0);
}

/** A key for a table's objects: schema (unless the current one) and name, lower case, made unique. */
async function freeKey(db: Db, m: Meta, table: { schema: string; name: string }): Promise<string> {
  const base = `${table.schema === m.defaultSchema ? '' : `${table.schema}_`}${table.name}`
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .slice(0, 90);
  const present = await presentObjects(db, m);
  for (let i = 1; ; i++) {
    const key = i === 1 ? base : `${base}_${i}`;
    const n = names(key);
    const used =
      (await db.rows(`SELECT 1 AS "x" FROM ${obj(m, '_sl_tables')} WHERE "track_key" = :p1`, values(key))).length > 0 || present.has(n.log) || present.has(n.track) || present.has(n.trigger);
    if (!used) return key;
  }
}

/** Drops a table's objects: the trigger first, so no application write meets a trigger whose log is gone. */
async function dropObjects(db: Db, m: Meta, key: string) {
  const n = names(key);
  await ddl(db, `DROP TRIGGER ${obj(m, n.trigger)}`, [4080]);
  await ddl(db, `DROP TABLE ${obj(m, n.log)} PURGE`, [942]);
  await ddl(db, `DROP TABLE ${obj(m, n.track)} PURGE`, [942]);
}

async function registryRow(db: Db, m: Meta, t: { schema: string; name: string }): Promise<RegistryRow | undefined> {
  return (await db.rows<RegistryRow>(`SELECT ${REGISTRY_COLUMNS} FROM ${obj(m, '_sl_tables')} WHERE "table_schema" = :p1 AND "table_name" = :p2`, values(t.schema, t.name)))[0];
}

/** Installs (or repairs) a table's tracking. In steps: Oracle's DDL commits. Runs under sync-link's setup lock. */
export async function installTracking(db: Db, m: Meta, table: TableRef) {
  if (table.name.toLowerCase().startsWith(META_PREFIX)) throw new DialectError('table_missing', `${table.name} is one of sync-link's own tables`);
  const t = located(m, table);
  const label = `${shown(t.schema)}.${shown(t.name)}`;
  const pk = await primaryKey(db, t);
  if (!pk) throw new DialectError('table_missing', `Table ${label} does not exist`);
  if (pk.length === 0) throw new DialectError('no_primary_key', `Table ${label} has no primary key, so its rows cannot be identified`);
  if (pk.some((c) => c.name.toLowerCase().startsWith(META_PREFIX))) {
    throw new DialectError('no_primary_key', `The primary key of ${label} has a column starting with ${META_PREFIX}, which sync-link reserves`);
  }
  if (pk.some((c) => ['BLOB', 'CLOB', 'NCLOB'].includes(c.type.toUpperCase()) || /WITH TIME ZONE/i.test(c.type))) {
    throw new DialectError('no_primary_key', `The primary key of ${label} has a column of a type sync-link cannot track`);
  }
  await ensureBase(db, m);
  const existing = await registryRow(db, m, t);
  const key = existing?.track_key ?? (await freeKey(db, m, t));
  await dropObjects(db, m, key);

  const n = names(key);
  const keyNames = pk.map((c) => c.name);
  const fields = '"_sl_deleted" NUMBER(1) NOT NULL, "_sl_origin" VARCHAR2(255 CHAR), "_sl_changed_at" TIMESTAMP(3) NOT NULL';
  await db.run(
    `CREATE TABLE ${obj(m, n.log)} ("_sl_seq" NUMBER(19) NOT NULL, ${pk.map(logColumn).join(', ')}, ${fields}, ` + `CONSTRAINT ${quoteStored(`${n.log}_pk`)} PRIMARY KEY ("_sl_seq"))`,
  );
  await db.run(
    `CREATE TABLE ${obj(m, n.track)} (${pk.map(trackColumn).join(', ')}, "_sl_version" NUMBER(19) NOT NULL, ${fields}, ` +
      `CONSTRAINT ${quoteStored(`${n.track}_pk`)} PRIMARY KEY (${keyNames.map(quoteStored).join(', ')}))`,
  );
  await db.run(`CREATE INDEX ${obj(m, `${n.track}_version`)} ON ${obj(m, n.track)} ("_sl_version")`);
  await createTrigger(db, m, key, t, keyNames, label);

  // Every (re)installation gets a version of its own: devices see from `sinceVersion` that changes
  // may have been missed (writes while the trigger was missing) and load the table again.
  const version = await nextVersion(db, m);
  const v = values(t.schema, t.name, key, JSON.stringify(keyNames.map(shown)), version, new Date().toISOString());
  if (existing) {
    await db.run(
      `UPDATE ${obj(m, '_sl_tables')} SET "track_key" = :p3, "key_columns" = :p4, "since_version" = :p5, "installed_at" = :p6 WHERE "table_schema" = :p1 AND "table_name" = :p2`,
      v,
    );
  } else {
    await db.run(`INSERT INTO ${obj(m, '_sl_tables')} (${REGISTRY_COLUMNS}) VALUES (:p1, :p2, :p3, :p4, :p5, :p6)`, v);
  }
  await db.connection.commit();
}

/**
 * Creates the trigger; one that does not compile is dropped at once: Oracle refuses every write
 * to a table whose trigger is invalid.
 */
async function createTrigger(db: Db, m: Meta, key: string, t: { schema: string; name: string }, pk: string[], label: string) {
  const name = names(key).trigger;
  const { warning } = await db.call(triggerText(m, key, t, pk).text, {});
  const errors = await db.rows<{ text: string }>(`SELECT text AS "text" FROM all_errors WHERE owner = :p1 AND name = :p2 AND type = 'TRIGGER' ORDER BY sequence`, values(m.schema, name));
  if (warning || errors.length > 0) {
    await ddl(db, `DROP TRIGGER ${obj(m, name)}`, [4080]);
    const why = errors.map((e) => e.text.trim()).join('; ') || messageOf(warning);
    throw new DialectError('db_unavailable', `The change tracking trigger of ${label} does not compile: ${why}`);
  }
}

export async function uninstallTracking(db: Db, m: Meta, table: TableRef) {
  const present = await presentObjects(db, m);
  if (!hasTable(present, '_sl_tables')) return;
  const row = await registryRow(db, m, located(m, table));
  if (!row) return;
  await dropObjects(db, m, row.track_key);
  await db.run(`DELETE FROM ${obj(m, '_sl_tables')} WHERE "table_schema" = :p1 AND "table_name" = :p2`, values(row.table_schema, row.table_name));
  await db.connection.commit();
}

/**
 * Drops every sync-link object but `_sl_locks` (its setup lock is held while this runs; the
 * caller drops it afterwards): triggers first, so no application write meets a half-removed setup.
 */
export async function removeTracking(db: Db, m: Meta) {
  const present = await presentObjects(db, m);
  for (const [name, o] of present) if (o.type === 'TRIGGER' && name.startsWith(`${META_PREFIX}trg_`)) await ddl(db, `DROP TRIGGER ${obj(m, name)}`, [4080]);
  for (const [name, o] of present) if (o.type === 'TABLE' && name !== LOCKS) await ddl(db, `DROP TABLE ${obj(m, name)} PURGE`, [942]);
  if (present.has(SEQUENCE)) await ddl(db, `DROP SEQUENCE ${obj(m, SEQUENCE)}`, [2289]);
}

export async function trackingStatus(db: Db, m: Meta): Promise<TrackingInfo> {
  const present = await presentObjects(db, m);
  const has = (name: string) => hasTable(present, name);
  if (!has('_sl_meta')) {
    return { installed: false, installationId: null, version: null, objectsVersion: null, prunedVersion: 0, problem: null, tables: [] };
  }
  const meta = new Map((await db.rows<{ key: string; value: string | null }>(`SELECT "key" AS "key", "value" AS "value" FROM ${obj(m, '_sl_meta')}`)).map((r) => [r.key, r.value ?? '']));
  const stateRow = has('_sl_state') ? (await db.rows<{ version: string }>(`SELECT "version" AS "version" FROM ${obj(m, '_sl_state')} WHERE "id" = 1`))[0] : undefined;
  const version = stateRow ? Number(stateRow.version) : undefined;
  const objectsVersion = Number(meta.get('objects_version') ?? 0);
  let problem: string | null = null;
  if (objectsVersion > OBJECTS_VERSION) problem = `sync-link's objects are of a newer sync-link version (${objectsVersion}).`;
  else if (version === undefined) problem = 'The change counter (_sl_state) is missing: changes are not numbered. Repairing a table creates it again.';

  const registered = has('_sl_tables');
  if (!problem && !registered) problem = 'The list of tracked tables (_sl_tables) is missing.';
  // As introspect lists them: the user's own schema first, then by the names shown.
  const own = (r: RegistryRow) => r.table_schema === m.defaultSchema;
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const registry = (registered ? await db.rows<RegistryRow>(`SELECT ${REGISTRY_COLUMNS} FROM ${obj(m, '_sl_tables')}`) : []).sort((a, b) =>
    own(a) !== own(b) ? (own(a) ? -1 : 1) : a.table_schema === b.table_schema ? cmp(shown(a.table_name), shown(b.table_name)) : cmp(shown(a.table_schema), shown(b.table_schema)),
  );
  const details = await tableDetails(db, m, registry, has);

  const tables: TrackedTableInfo[] = registry.map((r, i) => {
    const keyColumns = JSON.parse(r.key_columns) as string[];
    const n = names(r.track_key);
    const d = details[i]!;
    const tracked = has(n.track) && has(n.log);
    const trigger = present.get(n.trigger);
    let state: TrackingState = 'ok';
    if (!d.exists) state = 'table_missing';
    else if (JSON.stringify(d.key.map(shown)) !== r.key_columns) state = 'key_changed';
    else if (
      !tracked ||
      !d.trigger ||
      d.trigger.status !== 'ENABLED' ||
      d.trigger.tableOwner !== r.table_schema ||
      d.trigger.tableName !== r.table_name ||
      !d.trigger.body.includes(triggerText(m, r.track_key, { schema: r.table_schema, name: r.table_name }, d.key).signature) ||
      (trigger?.status !== 'VALID' && d.trigger.errors > 0)
    ) {
      state = 'triggers_missing';
    }
    const sinceVersion = r.since_version === null ? -1 : Number(r.since_version);
    return {
      schema: shownSchema(m, r.table_schema),
      name: shown(r.table_name),
      state,
      keyColumns,
      sinceVersion,
      installedAt: r.installed_at,
      lastChangeAt: d.lastChangeAt,
      deletedRows: d.deletedRows,
    };
  });

  const prunedVersion = Number(meta.get('pruned_version') ?? 0);
  return { installed: true, installationId: meta.get('installation_id') ?? null, version: version ?? null, objectsVersion, prunedVersion, problem, tables };
}

interface TableDetails {
  exists: boolean;
  /** Primary key columns (as stored), in key order. */
  key: string[];
  trigger: { status: string; tableOwner: string; tableName: string; body: string; errors: number } | null;
  lastChangeAt: string | null;
  deletedRows: number;
}

/** Of each registered table: the table, its primary key, its trigger, and its tracking table's last change; three queries per 300 tables. */
async function tableDetails(db: Db, m: Meta, registry: RegistryRow[], has: (name: string) => boolean): Promise<TableDetails[]> {
  const out: TableDetails[] = registry.map(() => ({ exists: false, key: [], trigger: null, lastChangeAt: null, deletedRows: 0 }));
  for (let from = 0; from < registry.length; from += 300) {
    const chunk = registry.slice(from, from + 300);
    const pairs = chunk.map((_, i) => `(:p${2 * i + 1}, :p${2 * i + 2})`).join(', ');
    const columns = await db.rows<{ owner: string; name: string; col: string | null }>(
      `SELECT t.owner AS "owner", t.table_name AS "name", cc.column_name AS "col"
       FROM all_tables t
       LEFT JOIN all_constraints c ON c.owner = t.owner AND c.table_name = t.table_name AND c.constraint_type = 'P'
       LEFT JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name AND cc.table_name = c.table_name
       WHERE (t.owner, t.table_name) IN (${pairs})
       ORDER BY t.owner, t.table_name, cc.position`,
      values(...chunk.flatMap((r) => [r.table_schema, r.table_name])),
    );
    const index = new Map(chunk.map((r, i) => [`${r.table_schema}\n${r.table_name}`, from + i]));
    for (const r of columns) {
      const i = index.get(`${r.owner}\n${r.name}`);
      if (i === undefined) continue;
      out[i]!.exists = true;
      if (r.col !== null) out[i]!.key.push(r.col);
    }
    const triggers = await db.rows<{ name: string; status: string; tableOwner: string; tableName: string; body: string | null; errors: string }>(
      `SELECT tg.trigger_name AS "name", tg.status AS "status", tg.table_owner AS "tableOwner", tg.table_name AS "tableName", tg.trigger_body AS "body",
              (SELECT COUNT(*) FROM all_errors e WHERE e.owner = tg.owner AND e.name = tg.trigger_name AND e.type = 'TRIGGER') AS "errors"
       FROM all_triggers tg WHERE tg.owner = :p1 AND tg.trigger_name IN (${chunk.map((_, i) => `:p${i + 2}`).join(', ')})`,
      values(m.schema, ...chunk.map((r) => names(r.track_key).trigger)),
    );
    const byTrigger = new Map(chunk.map((r, i) => [names(r.track_key).trigger, from + i]));
    for (const t of triggers) {
      const i = byTrigger.get(t.name);
      if (i !== undefined) out[i]!.trigger = { status: t.status, tableOwner: t.tableOwner, tableName: t.tableName, body: t.body ?? '', errors: Number(t.errors) };
    }
    const stats = chunk
      .map((r, i) => ({ i: from + i, track: names(r.track_key).track }))
      .filter((x) => has(x.track))
      .map((x) => `SELECT ${x.i} AS "i", ${changedAtExpr('MAX("_sl_changed_at")')} AS "last", SUM("_sl_deleted") AS "deleted" FROM ${obj(m, x.track)}`);
    if (stats.length > 0) {
      for (const r of await db.rows<{ i: number | string; last: string | null; deleted: string | null }>(stats.join('\nUNION ALL\n'))) {
        const d = out[Number(r.i)]!;
        d.lastChangeAt = r.last;
        d.deletedRows = Number(r.deleted ?? 0);
      }
    }
  }
  return out;
}

/**
 * Removes recorded deletes up to `upTo` from every tracking table and notes the version in
 * _sl_meta (pruned_version only grows). Only sync-link's own tables are written; the caller commits.
 */
export async function pruneDeleted(db: Db, m: Meta, upTo: number): Promise<number> {
  const present = await presentObjects(db, m);
  if (!hasTable(present, '_sl_meta') || !hasTable(present, '_sl_tables')) return 0;
  let removed = 0;
  for (const r of await db.rows<{ k: string }>(`SELECT "track_key" AS "k" FROM ${obj(m, '_sl_tables')} ORDER BY "track_key"`)) {
    if (!hasTable(present, names(r.k).track)) continue;
    removed += await db.run(`DELETE FROM ${obj(m, names(r.k).track)} WHERE "_sl_deleted" = 1 AND "_sl_version" <= :p1`, values(upTo));
  }
  const current = Number((await db.rows<{ value: string }>(`SELECT "value" AS "value" FROM ${obj(m, '_sl_meta')} WHERE "key" = 'pruned_version' FOR UPDATE WAIT ${LOCK_WAIT_S}`))[0]?.value ?? -1);
  if (current < 0) await db.run(`INSERT INTO ${obj(m, '_sl_meta')} ("key", "value") VALUES ('pruned_version', :p1)`, values(String(upTo)));
  else if (upTo > current) await db.run(`UPDATE ${obj(m, '_sl_meta')} SET "value" = :p1 WHERE "key" = 'pruned_version'`, values(String(upTo)));
  return removed;
}

/** The change counter; null when it is not there. */
export async function counter(db: Db, m: Meta): Promise<number | null> {
  try {
    const v = (await db.rows<{ version: string }>(`SELECT "version" AS "version" FROM ${obj(m, '_sl_state')} WHERE "id" = 1`))[0]?.version;
    return v === undefined || v === null ? null : Number(v);
  } catch (err) {
    if (missingTable(err)) return null;
    throw err;
  }
}

/** The counter, and which tracked tables changed after a version by whom (at most 100 origins per table). */
export async function changedSince(db: Db, m: Meta, after: number): Promise<ChangeSummary> {
  let head: { version: string | null; id: string | null } | undefined;
  try {
    head = (
      await db.rows<{ version: string | null; id: string | null }>(
        `SELECT (SELECT "version" FROM ${obj(m, '_sl_state')} WHERE "id" = 1) AS "version", (SELECT "value" FROM ${obj(m, '_sl_meta')} WHERE "key" = 'installation_id') AS "id" FROM dual`,
      )
    )[0];
  } catch (err) {
    if (missingTable(err)) return { version: null, installationId: null, tables: [] };
    throw err;
  }
  const version = head?.version === null || head?.version === undefined ? null : Number(head.version);
  const installationId = head?.id ?? null;
  const summary: ChangeSummary['tables'] = [];
  if (version === null || version <= after) return { version, installationId, tables: summary };
  try {
    const registry = await db.rows<{ s: string; t: string; k: string }>(
      `SELECT r."table_schema" AS "s", r."table_name" AS "t", r."track_key" AS "k" FROM ${obj(m, '_sl_tables')} r
       WHERE EXISTS (SELECT 1 FROM all_objects o WHERE o.owner = :p1 AND o.object_type = 'TABLE' AND o.object_name = '${META_PREFIX}track_' || r."track_key")`,
      values(m.schema),
    );
    if (registry.length === 0) return { version, installationId, tables: summary };
    const rows = await db.rows<{ i: number | string; o: string | null }>(
      registry
        .map((r, i) => `SELECT ${i} AS "i", "o" FROM (SELECT DISTINCT "_sl_origin" AS "o" FROM ${obj(m, names(r.k).track)} WHERE "_sl_version" > :p1 FETCH FIRST 100 ROWS ONLY)`)
        .join('\nUNION ALL\n'),
      values(after),
    );
    registry.forEach((r, i) => {
      const origins = rows.filter((x) => Number(x.i) === i).map((x) => x.o ?? null);
      if (origins.length > 0) summary.push({ table: { schema: shownSchema(m, r.s), name: shown(r.t) }, origins });
    });
  } catch (err) {
    // A repair dropped a tracking table meanwhile: the next look sees it again.
    if (missingTable(err)) return { version, installationId, tables: [] };
    throw err;
  }
  return { version, installationId, tables: summary };
}

/** The tracking tables of tables (stored owner and name; null: not tracked), in one query. */
export async function tracksOf(db: Db, m: Meta, tables: { schema: string; name: string }[]): Promise<(string | null)[]> {
  let rows: { s: string; t: string; k: string }[];
  try {
    rows = await db.rows(
      `SELECT r."table_schema" AS "s", r."table_name" AS "t", r."track_key" AS "k" FROM ${obj(m, '_sl_tables')} r
       WHERE EXISTS (SELECT 1 FROM all_objects o WHERE o.owner = :p1 AND o.object_type = 'TABLE' AND o.object_name = '${META_PREFIX}track_' || r."track_key")`,
      values(m.schema),
    );
  } catch (err) {
    if (missingTable(err)) return tables.map(() => null);
    throw err;
  }
  return tables.map((t) => {
    const r = rows.find((x) => x.s === t.schema && x.t === t.name);
    return r ? obj(m, names(r.k).track) : null;
  });
}
