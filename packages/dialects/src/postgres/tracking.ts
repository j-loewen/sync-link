import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { TrackedTableInfo, TrackingInfo, TrackingState } from '@sync-link/protocol';
import { DialectError, META_PREFIX, type ChangeSummary, type TableRef } from '../types';
import { literal, quote, tableName } from './sql';

/**
 * Change tracking in a PostgreSQL database that other applications write to.
 *
 * Objects, all in the meta schema (DB_META_SCHEMA, created if missing) except the triggers:
 * - `_sl_meta` (key, value): installation id, version of these objects, pruned version
 * - `_sl_state` (one row): the change counter; its row lock orders the numbering of changes
 * - `_sl_version_seq`: the numbers given to changes
 * - `_sl_tables`: the tracked tables
 * - per tracked table `_sl_track_<key>` (one row per changed row: key columns, version, deleted,
 *   origin, time) and the function `_sl_fn_<key>()`; on the table itself the triggers
 *   `_sl_changes` (rows) and `_sl_truncate`
 *
 * The triggers never wait for sync-link and never make another application's write fail:
 * - They record a change without a version (NULL). sync-link numbers recorded changes before it
 *   reads them (`assignVersions`), under the `_sl_state` lock, skipping rows of transactions still
 *   running. So versions follow the order in which changes became visible, and a device that read
 *   up to version n never misses a change that commits later with a smaller number. (Numbering in
 *   the trigger would hand out numbers in start order, and one counter row would make all writers
 *   of tracked tables wait for each other, with deadlocks.)
 * - The functions are SECURITY DEFINER: other applications' database users need no rights on
 *   sync-link's tables.
 * - TRUNCATE empties the table's tracking table and marks the table for reloading
 *   (`since_version` NULL; the next numbering gives it a new version).
 *
 * Origin: sync-link sets `sync_link.origin` with set_config(..., true) inside its own write
 * transactions; the setting ends with the transaction, so every other writer records NULL.
 */

/** Version of the objects above; changing them needs an upgrade step in `ensureBase`. */
export const OBJECTS_VERSION = 1;

/** The setting that holds the origin of sync-link's write transactions. */
export const ORIGIN_SETTING = 'sync_link.origin';

type Db = pg.ClientBase;

export interface Meta {
  /** The meta schema's name. */
  schema: string;
}

/** A sync-link object, qualified with the meta schema. */
export const obj = (m: Meta, name: string) => `${quote(m.schema)}.${quote(name)}`;

/** Changed-at as ISO 8601 in UTC with milliseconds, like the SQLite adapter's. */
export const isoTime = (expr: string) => `to_char(${expr} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

export const names = (key: string) => ({
  track: `${META_PREFIX}track_${key}`,
  index: `${META_PREFIX}track_${key}_version`,
  fn: `${META_PREFIX}fn_${key}`,
});
export const TRIGGERS = { rows: `${META_PREFIX}changes`, truncate: `${META_PREFIX}truncate` };

interface RegistryRow {
  table_schema: string;
  table_name: string;
  track_key: string;
  key_columns: string;
  since_version: string | null;
  installed_at: string;
}

export async function exists(db: Db, m: Meta, name: string): Promise<boolean> {
  const { rows } = await db.query<{ found: boolean }>('SELECT to_regclass($1) IS NOT NULL AS found', [obj(m, name)]);
  return rows[0]?.found === true;
}

interface KeyColumn {
  name: string;
  type: string;
  collation: string | null;
}

/** A table's oid and primary key columns in key order (types as format_type writes them); null if the table does not exist. */
export async function primaryKey(db: Db, table: TableRef): Promise<{ oid: number; schema: string; columns: KeyColumn[] } | null> {
  const found = await db.query<{ oid: number; schema: string }>(
    `SELECT c.oid::int AS oid, n.nspname AS schema FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = coalesce($1, current_schema()) AND c.relname = $2 AND c.relkind IN ('r', 'p')`,
    [table.schema, table.name],
  );
  const t = found.rows[0];
  if (!t) return null;
  const { rows } = await db.query<KeyColumn>(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
            CASE WHEN a.attcollation <> 0 AND a.attcollation <> ty.typcollation
              THEN (SELECT quote_ident(cn.nspname) || '.' || quote_ident(co.collname) FROM pg_collation co JOIN pg_namespace cn ON cn.oid = co.collnamespace WHERE co.oid = a.attcollation)
            END AS collation
     FROM pg_index i
     CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
     JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
     JOIN pg_type ty ON ty.oid = a.atttypid
     WHERE i.indrelid = $1 AND i.indisprimary
     ORDER BY k.ord`,
    [t.oid],
  );
  return { oid: t.oid, schema: t.schema, columns: rows };
}

/** The trigger function's body (pg_proc.prosrc keeps exactly this text). */
export function functionBody(m: Meta, key: string, table: TableRef, pk: string[]): string {
  const n = names(key);
  const track = obj(m, n.track);
  const cols = pk.map(quote).join(', ');
  const record = (row: 'OLD' | 'NEW', deleted: boolean) =>
    `INSERT INTO ${track} (${cols}, "_sl_version", "_sl_deleted", "_sl_origin", "_sl_changed_at")\n` +
    `    VALUES (${pk.map((c) => `${row}.${quote(c)}`).join(', ')}, NULL, ${deleted}, origin, clock_timestamp())\n` +
    `    ON CONFLICT (${cols}) DO UPDATE SET "_sl_version" = NULL, "_sl_deleted" = ${deleted}, "_sl_origin" = EXCLUDED."_sl_origin", "_sl_changed_at" = EXCLUDED."_sl_changed_at";`;
  const keyChanged = `(${pk.map((c) => `OLD.${quote(c)}`).join(', ')}) IS DISTINCT FROM (${pk.map((c) => `NEW.${quote(c)}`).join(', ')})`;
  return [
    '',
    'DECLARE',
    `  origin text := nullif(current_setting(${literal(ORIGIN_SETTING)}, true), '');`,
    'BEGIN',
    "  IF TG_OP = 'TRUNCATE' THEN",
    `    DELETE FROM ${track};`,
    `    UPDATE ${obj(m, '_sl_tables')} SET "since_version" = NULL WHERE "track_key" = ${literal(key)};`,
    '    RETURN NULL;',
    '  END IF;',
    // A changed key: the old key is deleted, the new one changed.
    `  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND ${keyChanged}) THEN`,
    `    ${record('OLD', true)}`,
    '  END IF;',
    "  IF TG_OP <> 'DELETE' THEN",
    `    ${record('NEW', false)}`,
    '  END IF;',
    '  RETURN NULL;',
    `END; -- tracks ${tableName(table).replaceAll('\n', ' ')}`,
    '',
  ].join('\n');
}

/** Serializes sync-link's own DDL (two servers, or install and a first push, at the same time). */
async function lockSetup(db: Db, m: Meta) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`sync-link setup ${m.schema}`]);
}

/** Creates (or completes) the meta schema and the base objects. Inside a transaction. */
export async function ensureBase(db: Db, m: Meta) {
  await lockSetup(db, m);
  const schemaExisted = (await db.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [m.schema])).rowCount! > 0;
  if (!schemaExisted) await db.query(`CREATE SCHEMA ${quote(m.schema)}`);
  await db.query(`CREATE TABLE IF NOT EXISTS ${obj(m, '_sl_meta')} ("key" text PRIMARY KEY, "value" text NOT NULL)`);
  const installed = Number((await db.query<{ value: string }>(`SELECT "value" FROM ${obj(m, '_sl_meta')} WHERE "key" = 'objects_version'`)).rows[0]?.value ?? 0);
  if (installed > OBJECTS_VERSION) {
    throw new DialectError('db_unavailable', `sync-link's objects in the database are of a newer sync-link version (${installed}); update sync-link.`);
  }
  await db.query(`CREATE TABLE IF NOT EXISTS ${obj(m, '_sl_state')} ("id" int PRIMARY KEY CHECK ("id" = 1), "version" bigint NOT NULL)`);
  await db.query(`CREATE SEQUENCE IF NOT EXISTS ${obj(m, '_sl_version_seq')} AS bigint MINVALUE 1`);
  await db.query(
    `CREATE TABLE IF NOT EXISTS ${obj(m, '_sl_tables')} ("table_schema" text NOT NULL, "table_name" text NOT NULL, "track_key" text NOT NULL UNIQUE, ` +
      `"key_columns" text NOT NULL, "since_version" bigint, "installed_at" text NOT NULL, PRIMARY KEY ("table_schema", "table_name"))`,
  );
  await ensureWriteObjects(db, m, false);
  // Versions never go back: a lost counter row or sequence starts after every recorded version.
  const highest = await highestRecorded(db, m);
  await db.query(`INSERT INTO ${obj(m, '_sl_state')} ("id", "version") VALUES (1, $1) ON CONFLICT ("id") DO NOTHING`, [highest]);
  const state = Number((await db.query<{ version: string }>(`SELECT "version" FROM ${obj(m, '_sl_state')} WHERE "id" = 1`)).rows[0]?.version ?? 0);
  const seq = (await db.query<{ last_value: string; is_called: boolean }>(`SELECT last_value, is_called FROM ${obj(m, '_sl_version_seq')}`)).rows[0]!;
  const used = Math.max(highest, state);
  if (used > 0 && (seq.is_called ? Number(seq.last_value) : 0) < used) {
    await db.query(`SELECT setval(${literal(obj(m, '_sl_version_seq'))}, $1::bigint, true)`, [used]);
  }
  const set = `INSERT INTO ${obj(m, '_sl_meta')} ("key", "value") VALUES ($1, $2) ON CONFLICT ("key") DO NOTHING`;
  await db.query(set, ['installation_id', randomUUID()]);
  await db.query(set, ['installed_at', new Date().toISOString()]);
  if (!schemaExisted) await db.query(set, ['created_schema', 'yes']);
  await db.query(`INSERT INTO ${obj(m, '_sl_meta')} ("key", "value") VALUES ('objects_version', $1) ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value"`, [
    String(OBJECTS_VERSION),
  ]);
}

/** The tables of write sessions: applied batches and the keys given to rows inserted with temporary keys. */
export async function ensureWriteObjects(db: Db, m: Meta, lock = true) {
  if (lock) {
    await lockSetup(db, m);
    await db.query(`CREATE SCHEMA IF NOT EXISTS ${quote(m.schema)}`);
  }
  await db.query(
    `CREATE TABLE IF NOT EXISTS ${obj(m, '_sl_batches')} ("device" text NOT NULL, "batch_id" text NOT NULL, "result" text NOT NULL, ` +
      `"applied_at" text NOT NULL, PRIMARY KEY ("device", "batch_id"))`,
  );
  await db.query(
    `CREATE TABLE IF NOT EXISTS ${obj(m, '_sl_keys')} ("device" text NOT NULL, "table_name" text NOT NULL, "temporary" text NOT NULL, ` +
      `"key" text NOT NULL, "created_at" text NOT NULL, PRIMARY KEY ("device", "table_name", "temporary"))`,
  );
}

/** The highest version in use: recorded changes, and the versions tables were installed at. */
async function highestRecorded(db: Db, m: Meta): Promise<number> {
  let highest = Number((await db.query<{ v: string | null }>(`SELECT max("since_version") AS v FROM ${obj(m, '_sl_tables')}`)).rows[0]?.v ?? 0);
  for (const key of await trackKeys(db, m)) {
    const v = (await db.query<{ v: string | null }>(`SELECT max("_sl_version") AS v FROM ${obj(m, names(key).track)}`)).rows[0]?.v;
    highest = Math.max(highest, Number(v ?? 0));
  }
  return highest;
}

/** Keys of the registered tables whose tracking table exists. */
async function trackKeys(db: Db, m: Meta): Promise<string[]> {
  const { rows } = await db.query<{ track_key: string }>(
    `SELECT "track_key" FROM ${obj(m, '_sl_tables')} WHERE to_regclass(quote_ident($1) || '.' || quote_ident('_sl_track_' || "track_key")) IS NOT NULL ORDER BY "track_key"`,
    [m.schema],
  );
  return rows.map((r) => r.track_key);
}

/**
 * Numbers the changes recorded since the last call, and tables truncated meanwhile. Changes of
 * transactions still running are skipped (SKIP LOCKED: never waits for another application);
 * they get their numbers once committed. Only writes sync-link's own tables.
 */
export async function assignVersions(db: Db, m: Meta): Promise<void> {
  if (!(await exists(db, m, '_sl_state')) || !(await exists(db, m, '_sl_tables'))) return;
  const keys = await trackKeys(db, m);
  const pendingChecks = [
    ...keys.map((k) => `EXISTS (SELECT 1 FROM ${obj(m, names(k).track)} WHERE "_sl_version" IS NULL)`),
    `EXISTS (SELECT 1 FROM ${obj(m, '_sl_tables')} WHERE "since_version" IS NULL)`,
  ];
  const pending = (await db.query<{ p: boolean }>(`SELECT ${pendingChecks.join(' OR ')} AS p`)).rows[0]?.p;
  if (!pending) return;
  const seq = literal(obj(m, '_sl_version_seq'));
  await db.query('BEGIN');
  try {
    const state = await db.query(`SELECT "version" FROM ${obj(m, '_sl_state')} WHERE "id" = 1 FOR UPDATE`);
    if (state.rowCount === 0) {
      await db.query('ROLLBACK');
      return;
    }
    for (const k of keys) {
      const track = obj(m, names(k).track);
      await db.query(
        `UPDATE ${track} SET "_sl_version" = nextval(${seq}) WHERE ctid = ANY (ARRAY(` +
          `SELECT ctid FROM ${track} WHERE "_sl_version" IS NULL ORDER BY "_sl_changed_at" FOR UPDATE SKIP LOCKED))`,
      );
    }
    const registry = obj(m, '_sl_tables');
    await db.query(
      `UPDATE ${registry} SET "since_version" = nextval(${seq}) WHERE ctid = ANY (ARRAY(SELECT ctid FROM ${registry} WHERE "since_version" IS NULL FOR UPDATE SKIP LOCKED))`,
    );
    await db.query(`UPDATE ${obj(m, '_sl_state')} SET "version" = greatest("version", (SELECT last_value FROM ${obj(m, '_sl_version_seq')})) WHERE "id" = 1`);
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

/** Takes the next version for something other than a change (a table's installation). Inside a transaction. */
async function nextVersion(db: Db, m: Meta): Promise<number> {
  await db.query(`SELECT "version" FROM ${obj(m, '_sl_state')} WHERE "id" = 1 FOR UPDATE`);
  const { rows } = await db.query<{ v: string }>(`SELECT nextval(${literal(obj(m, '_sl_version_seq'))}) AS v`);
  const v = Number(rows[0]!.v);
  await db.query(`UPDATE ${obj(m, '_sl_state')} SET "version" = greatest("version", $1) WHERE "id" = 1`, [v]);
  return v;
}

/** A key for a table's objects: its name as an identifier (PostgreSQL names have at most 63 bytes), made unique. */
async function freeKey(db: Db, m: Meta, table: TableRef): Promise<string> {
  const base = table.name.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 40);
  for (let i = 1; ; i++) {
    const key = i === 1 ? base : `${base}_${i}`;
    const n = names(key);
    const used =
      (await db.query(`SELECT 1 FROM ${obj(m, '_sl_tables')} WHERE lower("track_key") = lower($1)`, [key])).rowCount! > 0 ||
      (await db.query(`SELECT 1 FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = $1 AND c.relname IN ($2, $3)`, [m.schema, n.track, n.index]))
        .rowCount! > 0 ||
      (await db.query(`SELECT 1 FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = $1 AND p.proname = $2`, [m.schema, n.fn])).rowCount! > 0;
    if (!used) return key;
  }
}

async function dropObjects(db: Db, m: Meta, key: string, table: TableRef | null) {
  const n = names(key);
  if (table && (await primaryKey(db, table))) {
    await db.query(`DROP TRIGGER IF EXISTS ${quote(TRIGGERS.rows)} ON ${tableName(table)}`);
    await db.query(`DROP TRIGGER IF EXISTS ${quote(TRIGGERS.truncate)} ON ${tableName(table)}`);
  }
  // CASCADE: triggers left on a table that was renamed meanwhile.
  await db.query(`DROP FUNCTION IF EXISTS ${obj(m, n.fn)}() CASCADE`);
  await db.query(`DROP TABLE IF EXISTS ${obj(m, n.track)}`);
}

async function inTransaction<T>(db: Db, work: () => Promise<T>): Promise<T> {
  await db.query('BEGIN');
  try {
    // Waits at most this long for other applications' locks on the table (creating triggers needs one).
    await db.query(`SET LOCAL lock_timeout = '10s'`);
    const result = await work();
    await db.query('COMMIT');
    return result;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

export async function installTracking(db: Db, m: Meta, table: TableRef) {
  if (table.name.toLowerCase().startsWith(META_PREFIX)) throw new DialectError('table_missing', `${table.name} is one of sync-link's own tables`);
  if (table.schema === m.schema) throw new DialectError('table_missing', `${table.schema} is sync-link's own schema (DB_META_SCHEMA)`);
  await inTransaction(db, async () => {
    const pk = await primaryKey(db, table);
    if (!pk) throw new DialectError('table_missing', `Table ${tableName(table)} does not exist`);
    if (pk.columns.length === 0) throw new DialectError('no_primary_key', `Table ${table.name} has no primary key, so its rows cannot be identified`);
    if (pk.columns.some((c) => c.name.toLowerCase().startsWith(META_PREFIX))) {
      throw new DialectError('no_primary_key', `The primary key of ${table.name} has a column starting with ${META_PREFIX}, which sync-link reserves`);
    }
    const ref: TableRef = { schema: pk.schema, name: table.name };
    await ensureBase(db, m);
    const existing = (await db.query<RegistryRow>(`SELECT * FROM ${obj(m, '_sl_tables')} WHERE "table_schema" = $1 AND "table_name" = $2`, [ref.schema, ref.name]))
      .rows[0];
    const key = existing?.track_key ?? (await freeKey(db, m, ref));
    await dropObjects(db, m, key, ref);

    const n = names(key);
    const keyNames = pk.columns.map((c) => c.name);
    const keyColumns = pk.columns.map((c) => `${quote(c.name)} ${c.type}${c.collation ? ` COLLATE ${c.collation}` : ''} NOT NULL`).join(', ');
    await db.query(
      `CREATE TABLE ${obj(m, n.track)} (${keyColumns}, "_sl_version" bigint, "_sl_deleted" boolean NOT NULL, ` +
        `"_sl_origin" text, "_sl_changed_at" timestamptz NOT NULL, PRIMARY KEY (${keyNames.map(quote).join(', ')}))`,
    );
    await db.query(`CREATE INDEX ${quote(n.index)} ON ${obj(m, n.track)} ("_sl_version")`);
    await db.query(
      `CREATE FUNCTION ${obj(m, n.fn)}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $sl$${functionBody(m, key, ref, keyNames)}$sl$`,
    );
    // Only sync-link's own triggers run it (functions are executable by everyone by default).
    await db.query(`REVOKE ALL ON FUNCTION ${obj(m, n.fn)}() FROM PUBLIC`);
    await db.query(`CREATE TRIGGER ${quote(TRIGGERS.rows)} AFTER INSERT OR UPDATE OR DELETE ON ${tableName(ref)} FOR EACH ROW EXECUTE FUNCTION ${obj(m, n.fn)}()`);
    await db.query(`CREATE TRIGGER ${quote(TRIGGERS.truncate)} AFTER TRUNCATE ON ${tableName(ref)} FOR EACH STATEMENT EXECUTE FUNCTION ${obj(m, n.fn)}()`);

    // Every (re)installation gets a version of its own: devices see from `sinceVersion` that changes
    // may have been missed (writes while the triggers were missing) and load the table again.
    const version = await nextVersion(db, m);
    await db.query(
      `INSERT INTO ${obj(m, '_sl_tables')} ("table_schema", "table_name", "track_key", "key_columns", "since_version", "installed_at") VALUES ($1, $2, $3, $4, $5, $6) ` +
        `ON CONFLICT ("table_schema", "table_name") DO UPDATE SET "track_key" = EXCLUDED."track_key", "key_columns" = EXCLUDED."key_columns", ` +
        `"since_version" = EXCLUDED."since_version", "installed_at" = EXCLUDED."installed_at"`,
      [ref.schema, ref.name, key, JSON.stringify(keyNames), version, new Date().toISOString()],
    );
  });
}

export async function uninstallTracking(db: Db, m: Meta, table: TableRef) {
  if (!(await exists(db, m, '_sl_tables'))) return;
  await inTransaction(db, async () => {
    const row = (
      await db.query<RegistryRow>(`SELECT * FROM ${obj(m, '_sl_tables')} WHERE "table_schema" = coalesce($1, current_schema()) AND "table_name" = $2`, [
        table.schema,
        table.name,
      ])
    ).rows[0];
    if (!row) return;
    await dropObjects(db, m, row.track_key, { schema: row.table_schema, name: row.table_name });
    await db.query(`DELETE FROM ${obj(m, '_sl_tables')} WHERE "table_schema" = $1 AND "table_name" = $2`, [row.table_schema, row.table_name]);
  });
}

/** Drops every sync-link object: triggers first, so no application write ever meets a half-removed setup. */
export async function removeTracking(db: Db, m: Meta) {
  await inTransaction(db, async () => {
    const triggers = await db.query<{ tgname: string; rel: string }>(
      `SELECT t.tgname, t.tgrelid::regclass::text AS rel FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace s ON s.oid = p.pronamespace
       WHERE s.nspname = $1 AND p.proname LIKE '\\_sl\\_%' AND NOT t.tgisinternal`,
      [m.schema],
    );
    for (const t of triggers.rows) await db.query(`DROP TRIGGER IF EXISTS ${quote(t.tgname)} ON ${t.rel}`);
    const created = (await exists(db, m, '_sl_meta'))
      ? (await db.query(`SELECT 1 FROM ${obj(m, '_sl_meta')} WHERE "key" = 'created_schema'`)).rowCount! > 0
      : false;
    const fns = await db.query<{ proname: string }>(
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = $1 AND p.proname LIKE '\\_sl\\_%'`,
      [m.schema],
    );
    for (const f of fns.rows) await db.query(`DROP FUNCTION IF EXISTS ${obj(m, f.proname)}() CASCADE`);
    const rels = await db.query<{ relname: string; relkind: string }>(
      `SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = $1 AND c.relname LIKE '\\_sl\\_%' AND c.relkind IN ('r', 'S')`,
      [m.schema],
    );
    for (const r of rels.rows) await db.query(`DROP ${r.relkind === 'S' ? 'SEQUENCE' : 'TABLE'} IF EXISTS ${obj(m, r.relname)} CASCADE`);
    if (created) {
      const left = await db.query(`SELECT 1 FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = $1 LIMIT 1`, [m.schema]);
      if (left.rowCount === 0) await db.query(`DROP SCHEMA IF EXISTS ${quote(m.schema)}`);
    }
  });
}

export async function trackingStatus(db: Db, m: Meta): Promise<TrackingInfo> {
  if (!(await exists(db, m, '_sl_meta'))) {
    return { installed: false, installationId: null, version: null, objectsVersion: null, prunedVersion: 0, problem: null, tables: [] };
  }
  await assignVersions(db, m);
  const meta = new Map((await db.query<{ key: string; value: string }>(`SELECT "key", "value" FROM ${obj(m, '_sl_meta')}`)).rows.map((r) => [r.key, r.value]));
  const stateRow = (await exists(db, m, '_sl_state'))
    ? (await db.query<{ version: string }>(`SELECT "version" FROM ${obj(m, '_sl_state')} WHERE "id" = 1`)).rows[0]
    : undefined;
  const version = stateRow ? Number(stateRow.version) : undefined;
  const objectsVersion = Number(meta.get('objects_version') ?? 0);
  let problem: string | null = null;
  if (objectsVersion > OBJECTS_VERSION) problem = `sync-link's objects are of a newer sync-link version (${objectsVersion}).`;
  else if (version === undefined) problem = 'The change counter (_sl_state) is missing: changes are not numbered. Repairing a table creates it again.';

  const registered = await exists(db, m, '_sl_tables');
  if (!problem && !registered) problem = 'The list of tracked tables (_sl_tables) is missing.';
  const registry = registered ? (await db.query<RegistryRow>(`SELECT * FROM ${obj(m, '_sl_tables')} ORDER BY "table_schema", "table_name"`)).rows : [];

  const tables: TrackedTableInfo[] = [];
  for (const r of registry) {
    const keyColumns = JSON.parse(r.key_columns) as string[];
    const n = names(r.track_key);
    const ref = { schema: r.table_schema, name: r.table_name };
    const pk = await primaryKey(db, ref);
    const tracked = await exists(db, m, n.track);
    let state: TrackingState = 'ok';
    if (!pk) state = 'table_missing';
    else if (JSON.stringify(pk.columns.map((c) => c.name)) !== r.key_columns) state = 'key_changed';
    else if (!tracked || !(await triggersIntact(db, m, pk.oid, r.track_key, ref, keyColumns))) state = 'triggers_missing';
    let lastChangeAt: string | null = null;
    let deletedRows = 0;
    if (tracked) {
      const s = (
        await db.query<{ last: string | null; deleted: string }>(
          `SELECT ${isoTime('max("_sl_changed_at")')} AS last, count(*) FILTER (WHERE "_sl_deleted") AS deleted FROM ${obj(m, n.track)}`,
        )
      ).rows[0];
      lastChangeAt = s?.last ?? null;
      deletedRows = Number(s?.deleted ?? 0);
    }
    // Truncated after the numbering above: a version it cannot have, so devices reload it now (and again once numbered).
    const sinceVersion = r.since_version === null ? -1 : Number(r.since_version);
    tables.push({ schema: r.table_schema, name: r.table_name, state, keyColumns, sinceVersion, installedAt: r.installed_at, lastChangeAt, deletedRows });
  }

  const prunedVersion = Number(meta.get('pruned_version') ?? 0);
  return { installed: true, installationId: meta.get('installation_id') ?? null, version: version ?? null, objectsVersion, prunedVersion, problem, tables };
}

/** Both triggers on the table, enabled, running the function with the expected code. */
async function triggersIntact(db: Db, m: Meta, oid: number, key: string, table: TableRef, pk: string[]): Promise<boolean> {
  const n = names(key);
  const fn = (
    await db.query<{ oid: number; src: string }>(
      `SELECT p.oid::int AS oid, p.prosrc AS src FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = $1 AND p.proname = $2 AND p.pronargs = 0`,
      [m.schema, n.fn],
    )
  ).rows[0];
  if (!fn || fn.src !== functionBody(m, key, table, pk)) return false;
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = $1 AND tgfoid = $2 AND tgname IN ($3, $4) AND tgenabled <> 'D'`,
    [oid, fn.oid, TRIGGERS.rows, TRIGGERS.truncate],
  );
  return rows[0]?.n === 2;
}

/**
 * Removes recorded deletes up to `upTo` from every tracking table and notes the version in
 * _sl_meta (pruned_version only grows). Only sync-link's own tables are written.
 */
export async function pruneDeleted(db: Db, m: Meta, upTo: number): Promise<number> {
  if (!(await exists(db, m, '_sl_meta')) || !(await exists(db, m, '_sl_tables'))) return 0;
  const keys = await trackKeys(db, m);
  await db.query('BEGIN');
  try {
    let removed = 0;
    for (const k of keys) {
      removed += (await db.query(`DELETE FROM ${obj(m, names(k).track)} WHERE "_sl_deleted" AND "_sl_version" <= $1`, [upTo])).rowCount ?? 0;
    }
    await db.query(
      `INSERT INTO ${obj(m, '_sl_meta')} ("key", "value") VALUES ('pruned_version', $1) ` +
        `ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value" WHERE ${obj(m, '_sl_meta')}."value"::bigint < EXCLUDED."value"::bigint`,
      [String(upTo)],
    );
    await db.query('COMMIT');
    return removed;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

/** The counter, and which tracked tables changed after a version by whom (at most 100 origins per table). */
export async function changedSince(db: Db, m: Meta, after: number): Promise<ChangeSummary> {
  if (!(await exists(db, m, '_sl_state')) || !(await exists(db, m, '_sl_meta'))) return { version: null, installationId: null, tables: [] };
  await assignVersions(db, m);
  const v = (await db.query<{ version: string }>(`SELECT "version" FROM ${obj(m, '_sl_state')} WHERE "id" = 1`)).rows[0]?.version;
  const version = v === undefined ? null : Number(v);
  const installationId = (await db.query<{ value: string }>(`SELECT "value" FROM ${obj(m, '_sl_meta')} WHERE "key" = 'installation_id'`)).rows[0]?.value ?? null;
  const tables: ChangeSummary['tables'] = [];
  if (version !== null && version > after && (await exists(db, m, '_sl_tables'))) {
    const registry = (await db.query<{ table_schema: string; table_name: string; track_key: string }>(`SELECT "table_schema", "table_name", "track_key" FROM ${obj(m, '_sl_tables')}`))
      .rows;
    for (const r of registry) {
      const track = names(r.track_key).track;
      if (!(await exists(db, m, track))) continue;
      const origins = (await db.query<{ o: string | null }>(`SELECT DISTINCT "_sl_origin" AS o FROM ${obj(m, track)} WHERE "_sl_version" > $1 LIMIT 100`, [after])).rows.map(
        (x) => x.o,
      );
      if (origins.length > 0) tables.push({ table: { schema: r.table_schema, name: r.table_name }, origins });
    }
  }
  return { version, installationId, tables };
}

/** The tracking table of a registered table, or null. */
export async function trackOf(db: Db, m: Meta, table: TableRef): Promise<string | null> {
  if (!(await exists(db, m, '_sl_tables'))) return null;
  const key = (
    await db.query<{ track_key: string }>(`SELECT "track_key" FROM ${obj(m, '_sl_tables')} WHERE "table_schema" = coalesce($1, current_schema()) AND "table_name" = $2`, [
      table.schema,
      table.name,
    ])
  ).rows[0]?.track_key;
  if (key === undefined || !(await exists(db, m, names(key).track))) return null;
  return obj(m, names(key).track);
}
