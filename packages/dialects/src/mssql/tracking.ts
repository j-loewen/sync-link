import { randomUUID } from 'node:crypto';
import type { TrackedTableInfo, TrackingInfo, TrackingState } from '@sync-link/protocol';
import { DialectError, META_PREFIX, type ChangeSummary, type TableRef } from '../types';
import { errno, literal, quote, values, type ColumnTypes, type Db } from './sql';
import { mssqlDeclaration, type MssqlColumnType } from './types';

/**
 * Change tracking in a SQL Server database that other applications write to.
 *
 * Objects, all in the meta schema (DB_META_SCHEMA, created if missing) except the triggers:
 * - `_sl_meta` (key, value): installation id, version of these objects, pruned version
 * - `_sl_state` (one row): the change counter; its row lock orders the numbering of changes
 * - `_sl_tables`: the tracked tables; `_sl_log_seq`: the sequence that orders logged changes
 * - per tracked table `_sl_log_<key>` (what the trigger writes: one row per changed row,
 *   unnumbered) and `_sl_track_<key>` (one row per changed row: key columns, version, deleted,
 *   origin, time); on the table itself the trigger `_sl_trg_<key>` (AFTER INSERT, UPDATE, DELETE)
 *
 * The trigger never waits for sync-link and never makes another application's write fail: it only
 * appends rows to the table's log (keys from a sequence, so writers do not meet each other there,
 * and @@IDENTITY of the application's insert stays its own; lock escalation is off for the log).
 * sync-link numbers logged changes before it reads them (`assignVersions`), under the `_sl_state`
 * lock, moving them into the tracking table. It skips log rows of transactions still running
 * (READPAST), so versions follow the order in which changes became visible, and a device that read
 * up to version n never misses a change that commits later with a smaller number.
 *
 * Rights: when the tracked table and the meta schema have the same owner (usually dbo), ownership
 * chaining lets the trigger write the log whoever changes the table. Otherwise the trigger runs
 * as sync-link's database user (WITH EXECUTE AS SELF).
 *
 * Origin: sync-link sets SESSION_CONTEXT(N'sync_link_origin') on its own connection for the time
 * of a write transaction; every other session records NULL.
 *
 * Not seen by the trigger, so devices keep the old rows until they load the table again
 * (repairing the table's tracking makes them): TRUNCATE TABLE, and bulk loads without FIRE_TRIGGERS.
 */

/** Version of the objects above; changing them needs an upgrade step in `ensureBase`. */
export const OBJECTS_VERSION = 1;

/** The SESSION_CONTEXT key that holds the origin of sync-link's write transactions. */
export const ORIGIN_KEY = 'sync_link_origin';

/** Log rows numbered per statement (below 5000 locks: lock escalation). */
const ASSIGN_CHUNK = 4000;

export interface Meta {
  /** The meta schema's name. */
  schema: string;
  /** The schema a table without one is in: the user's default schema (set when connected). */
  defaultSchema: string;
}

/** A sync-link object, qualified with the meta schema. */
export const obj = (m: Meta, name: string) => `${quote(m.schema)}.${quote(name)}`;
export const qualified = (schema: string, name: string) => `${quote(schema)}.${quote(name)}`;
export const schemaOf = (m: Meta, t: TableRef) => t.schema ?? m.defaultSchema;

/** A datetime2 as CONVERT(..., 126) writes it (UTC) as ISO 8601 with milliseconds. */
export const isoTime = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const [date, time = '00:00:00'] = v.split('T');
  const [hms, fraction = ''] = time.split('.');
  return `${date}T${hms}.${fraction.padEnd(3, '0').slice(0, 3)}Z`;
};
export const changedAtExpr = (expr: string) => `CONVERT(varchar(30), ${expr}, 126)`;

export const SEQUENCE = `${META_PREFIX}log_seq`;
export const names = (key: string) => ({
  log: `${META_PREFIX}log_${key}`,
  track: `${META_PREFIX}track_${key}`,
  trigger: `${META_PREFIX}trg_${key}`,
});

/** SQL for a column's system type name (alias types resolved). */
const TYPE_NAME_SQL = 'CASE WHEN ty.is_user_defined = 0 THEN ty.name ELSE TYPE_NAME(c.system_type_id) END';

interface RegistryRow {
  table_schema: string;
  table_name: string;
  track_key: string;
  key_columns: string;
  since_version: bigint | null;
  installed_at: string;
}

/** sync-link's tables in its schema (lower case names), as one statement of a batch. */
const PRESENT_SQL = (p: string) => `SELECT name FROM sys.tables WHERE schema_id = SCHEMA_ID(${p}) AND name LIKE '!_sl!_%' ESCAPE '!'`;
const presentSet = (rows: Record<string, unknown>[] | undefined) => new Set((rows ?? []).map((r) => String(r.name).toLowerCase()));
/**
 * A statement of a batch that reads one of sync-link's tables if it is there; an empty result set
 * if not, so the result sets keep their places (a missing table is resolved when the statement runs).
 */
const ifThere = (p: string, select: string) => `IF OBJECT_ID(${p}, 'U') IS NOT NULL ${select} ELSE SELECT TOP (0) 1 AS [none]`;

export async function exists(db: Db, m: Meta, name: string, kind = 'U'): Promise<boolean> {
  const found = await db.rows<{ id: number | null }>('SELECT OBJECT_ID(@p1, @p2) AS id', values(obj(m, name), kind));
  return found[0]?.id !== null && found[0]?.id !== undefined;
}

export interface KeyColumn extends MssqlColumnType {
  name: string;
  collation: string | null;
}

interface TableInfo {
  id: number;
  schema: string;
  name: string;
  /** The table's owner (its own, else its schema's). */
  owner: number;
}

async function tableInfo(db: Db, schema: string, name: string): Promise<TableInfo | null> {
  const found = await db.rows<TableInfo>(
    `SELECT t.object_id AS id, s.name AS [schema], t.name AS name, COALESCE(t.principal_id, s.principal_id) AS owner
     FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id WHERE s.name = @p1 AND t.name = @p2`,
    values(schema, name),
  );
  return found[0] ?? null;
}

/** A table's primary key columns in key order with their types; null if the table does not exist. */
export async function primaryKey(db: Db, table: { schema: string; name: string }): Promise<{ table: TableInfo; columns: KeyColumn[] } | null> {
  const t = await tableInfo(db, table.schema, table.name);
  if (!t) return null;
  const columns = await db.rows<KeyColumn>(
    `SELECT c.name, ${TYPE_NAME_SQL} AS type, c.max_length AS maxLength, c.precision, c.scale, c.collation_name AS collation
     FROM sys.indexes i
     JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
     JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
     JOIN sys.types ty ON ty.user_type_id = c.user_type_id
     WHERE i.object_id = @p1 AND i.is_primary_key = 1 AND ic.key_ordinal > 0
     ORDER BY ic.key_ordinal`,
    values(t.id),
  );
  return { table: t, columns };
}

/** The columns of a table with their types; empty if the table does not exist. */
export async function columnTypes(db: Db, table: string): Promise<ColumnTypes> {
  const rows = await db.rows<MssqlColumnType & { name: string }>(
    `SELECT c.name, ${TYPE_NAME_SQL} AS type, c.max_length AS maxLength, c.precision, c.scale
     FROM sys.columns c JOIN sys.types ty ON ty.user_type_id = c.user_type_id WHERE c.object_id = OBJECT_ID(@p1)`,
    values(table),
  );
  return new Map(rows.map((r) => [r.name, { type: r.type, maxLength: r.maxLength, precision: r.precision, scale: r.scale }]));
}

/** A key column in sync-link's tables: the same type and collation (rowversion as the bytes it is). */
const columnDefinition = (c: KeyColumn) => {
  const t = c.type.toLowerCase();
  const declaration = t === 'timestamp' || t === 'rowversion' ? 'binary(8)' : mssqlDeclaration(c);
  return `${quote(c.name)} ${declaration}${c.collation ? ` COLLATE ${c.collation}` : ''} NOT NULL`;
};

/** The trigger exactly as sys.sql_modules keeps it (the CREATE statement). */
export function triggerText(m: Meta, key: string, table: { schema: string; name: string }, pk: string[], chained: boolean): string {
  const n = names(key);
  const log = obj(m, n.log);
  const cols = pk.map(quote).join(', ');
  const fields = `${cols}, [_sl_deleted], [_sl_origin], [_sl_changed_at]`;
  const same = pk.map((c) => `i.${quote(c)} = d.${quote(c)}`).join(' AND ');
  return [
    `CREATE TRIGGER ${qualified(table.schema, n.trigger)} ON ${qualified(table.schema, table.name)}`,
    // Without the same owner, the trigger writes the log with sync-link's rights.
    ...(chained ? [] : ['WITH EXECUTE AS SELF']),
    'AFTER INSERT, UPDATE, DELETE',
    'AS',
    'BEGIN',
    '  -- sync-link change tracking (docs/databases.md): logs the keys of changed rows.',
    '  SET NOCOUNT ON;',
    '  IF NOT EXISTS (SELECT 1 FROM inserted) AND NOT EXISTS (SELECT 1 FROM deleted) RETURN;',
    `  DECLARE @origin nvarchar(255) = CONVERT(nvarchar(255), SESSION_CONTEXT(${literal(ORIGIN_KEY)}));`,
    '  DECLARE @now datetime2(3) = SYSUTCDATETIME();',
    // Deleted rows, and old keys of rows whose key changed.
    `  INSERT INTO ${log} (${fields})`,
    `    SELECT ${pk.map((c) => `d.${quote(c)}`).join(', ')}, 1, @origin, @now FROM deleted d`,
    `    WHERE NOT EXISTS (SELECT 1 FROM inserted i WHERE ${same});`,
    `  INSERT INTO ${log} (${fields})`,
    `    SELECT ${pk.map((c) => `i.${quote(c)}`).join(', ')}, 0, @origin, @now FROM inserted i;`,
    'END',
  ].join('\n');
}

/**
 * Serializes sync-link's own DDL (two servers, or install and a first push, at the same time):
 * an application lock held until the transaction ends.
 */
export async function lockSetup(db: Db, m: Meta) {
  const got = await db.rows<{ r: number }>(
    `DECLARE @r int; EXEC @r = sp_getapplock @Resource = @p1, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 30000; SELECT @r AS r`,
    values(`sync-link setup ${m.schema}`),
  );
  if ((got[0]?.r ?? -1) < 0) throw new DialectError('db_unavailable', 'Another sync-link server is changing the change tracking objects; try again.');
}

/** Creates (or completes) the meta schema and the base objects. In the setup transaction. */
export async function ensureBase(db: Db, m: Meta) {
  const createdSchema = await ensureSchema(db, m);
  await db.run(
    `IF OBJECT_ID(@p1, 'U') IS NULL CREATE TABLE ${obj(m, '_sl_meta')} ([key] nvarchar(64) COLLATE Latin1_General_BIN2 NOT NULL PRIMARY KEY, [value] nvarchar(max) NOT NULL)`,
    values(obj(m, '_sl_meta')),
  );
  const installed = Number((await db.rows<{ value: string }>(`SELECT [value] FROM ${obj(m, '_sl_meta')} WHERE [key] = N'objects_version'`))[0]?.value ?? 0);
  if (installed > OBJECTS_VERSION) {
    throw new DialectError('db_unavailable', `sync-link's objects in the database are of a newer sync-link version (${installed}); update sync-link.`);
  }
  await db.run(`IF OBJECT_ID(@p1, 'U') IS NULL CREATE TABLE ${obj(m, '_sl_state')} ([id] int NOT NULL PRIMARY KEY, [version] bigint NOT NULL)`, values(obj(m, '_sl_state')));
  await db.run(
    `IF OBJECT_ID(@p1, 'U') IS NULL CREATE TABLE ${obj(m, '_sl_tables')} ([table_schema] sysname NOT NULL, [table_name] sysname NOT NULL, ` +
      `[track_key] nvarchar(128) NOT NULL UNIQUE, [key_columns] nvarchar(max) NOT NULL, [since_version] bigint NULL, [installed_at] varchar(32) NOT NULL, ` +
      `PRIMARY KEY ([table_schema], [table_name]))`,
    values(obj(m, '_sl_tables')),
  );
  await db.run(`IF OBJECT_ID(@p1, 'SO') IS NULL CREATE SEQUENCE ${obj(m, SEQUENCE)} AS bigint START WITH 1 CACHE 1000`, values(obj(m, SEQUENCE)));
  await ensureWriteObjects(db, m);
  // Versions never go back: a lost counter row starts after every recorded version.
  if ((await db.rows(`SELECT 1 AS x FROM ${obj(m, '_sl_state')} WHERE [id] = 1`)).length === 0) {
    await db.run(`INSERT INTO ${obj(m, '_sl_state')} ([id], [version]) VALUES (1, @p1)`, values(await highestRecorded(db, m)));
  }
  const set = async (key: string, value: string) =>
    db.run(`IF NOT EXISTS (SELECT 1 FROM ${obj(m, '_sl_meta')} WHERE [key] = @p1) INSERT INTO ${obj(m, '_sl_meta')} ([key], [value]) VALUES (@p1, @p2)`, values(key, value));
  await set('installation_id', randomUUID());
  await set('installed_at', new Date().toISOString());
  if (createdSchema) await set('created_schema', 'yes');
  await db.run(`UPDATE ${obj(m, '_sl_meta')} SET [value] = @p2 WHERE [key] = @p1`, values('objects_version', String(OBJECTS_VERSION)));
  await set('objects_version', String(OBJECTS_VERSION));
}

/**
 * Creates the meta schema if missing; true if it did. Owned by dbo where sync-link may do that
 * (db_owner): then triggers on dbo's tables reach the logs by ownership chaining.
 */
async function ensureSchema(db: Db, m: Meta): Promise<boolean> {
  if ((await db.rows<{ id: number | null }>('SELECT SCHEMA_ID(@p1) AS id', values(m.schema)))[0]?.id != null) return false;
  const owner = (await db.rows<{ owner: number }>(`SELECT CASE WHEN USER_NAME() = 'dbo' OR IS_ROLEMEMBER('db_owner') = 1 THEN 1 ELSE 0 END AS owner`))[0]?.owner === 1;
  await db.run(`EXEC (${literal(`CREATE SCHEMA ${quote(m.schema)}${owner ? ' AUTHORIZATION [dbo]' : ''}`)})`);
  return true;
}

/** The tables of write sessions: applied batches and the keys given to rows inserted with temporary keys. */
export async function ensureWriteObjects(db: Db, m: Meta) {
  await ensureSchema(db, m);
  const bin = 'COLLATE Latin1_General_BIN2';
  await db.run(
    `IF OBJECT_ID(@p1, 'U') IS NULL CREATE TABLE ${obj(m, '_sl_batches')} ([device] nvarchar(100) ${bin} NOT NULL, [batch_id] nvarchar(100) ${bin} NOT NULL, ` +
      `[result] nvarchar(max) NOT NULL, [applied_at] varchar(32) NOT NULL, PRIMARY KEY ([device], [batch_id]))`,
    values(obj(m, '_sl_batches')),
  );
  await db.run(
    `IF OBJECT_ID(@p1, 'U') IS NULL CREATE TABLE ${obj(m, '_sl_keys')} ([device] nvarchar(100) ${bin} NOT NULL, [table_name] nvarchar(200) ${bin} NOT NULL, ` +
      `[temporary] nvarchar(100) ${bin} NOT NULL, [key] nvarchar(max) NOT NULL, [created_at] varchar(32) NOT NULL, PRIMARY KEY ([device], [table_name], [temporary]))`,
    values(obj(m, '_sl_keys')),
  );
}

/** The highest version in use: recorded changes, and the versions tables were installed at. */
async function highestRecorded(db: Db, m: Meta): Promise<number> {
  let highest = Number((await db.rows<{ v: bigint | null }>(`SELECT MAX([since_version]) AS v FROM ${obj(m, '_sl_tables')}`))[0]?.v ?? 0);
  for (const key of await trackKeys(db, m)) {
    const v = (await db.rows<{ v: bigint | null }>(`SELECT MAX([_sl_version]) AS v FROM ${obj(m, names(key).track)}`))[0]?.v;
    highest = Math.max(highest, Number(v ?? 0));
  }
  return highest;
}

/** Keys of the registered tables whose log and tracking tables exist. */
async function trackKeys(db: Db, m: Meta): Promise<string[]> {
  const registry = await db.rows<{ track_key: string }>(`SELECT [track_key] FROM ${obj(m, '_sl_tables')} ORDER BY [track_key]`);
  const present = new Set(
    (await db.rows<{ name: string }>(`SELECT name FROM sys.tables WHERE schema_id = SCHEMA_ID(@p1) AND name LIKE '!_sl!_%' ESCAPE '!'`, values(m.schema))).map((r) =>
      r.name.toLowerCase(),
    ),
  );
  return registry.map((r) => r.track_key).filter((k) => present.has(names(k).log.toLowerCase()) && present.has(names(k).track.toLowerCase()));
}

/** A table that is gone (a repair dropped it while a reader looked): readers skip it. */
export const missingTable = (err: unknown) => errno(err) === 208;

/**
 * Numbers the changes logged and committed since the last call: moves them from the tables' logs
 * into their tracking tables (the latest change of a row wins). Changes of transactions still
 * running are skipped (READPAST); they get their numbers once committed. Only writes sync-link's
 * own tables. Runs in its own READ COMMITTED transaction (`db`).
 */
export async function assignVersions(db: Db, m: Meta): Promise<void> {
  // One round trip for what is there, one to see whether anything waits; numbering only then.
  const [tables, rows] = await db.sets(
    `${PRESENT_SQL('@p1')};\n${ifThere('@p2', `SELECT [track_key], [key_columns] FROM ${obj(m, '_sl_tables')} ORDER BY [track_key]`)}`,
    values(m.schema, obj(m, '_sl_tables')),
  );
  const present = presentSet(tables);
  if (!present.has('_sl_state') || !present.has('_sl_tables')) return;
  const registry = new Map(
    (rows ?? [])
      .map((r) => [String(r.track_key), JSON.parse(String(r.key_columns)) as string[]] as const)
      .filter(([k]) => present.has(names(k).log.toLowerCase()) && present.has(names(k).track.toLowerCase())),
  );
  const keys = [...registry.keys()];
  if (keys.length === 0) return;
  const pending = await db.rows<{ p: number }>(
    `SELECT CASE WHEN ${keys.map((k) => `EXISTS (SELECT 1 FROM ${obj(m, names(k).log)} WITH (READCOMMITTEDLOCK, READPAST))`).join(' OR ')} THEN 1 ELSE 0 END AS p`,
  );
  if (!pending[0]?.p) return;
  const state = await db.rows<{ version: bigint }>(`SELECT [version] FROM ${obj(m, '_sl_state')} WITH (UPDLOCK, HOLDLOCK) WHERE [id] = 1`);
  if (!state[0]) return;
  let version = Number(state[0].version);
  for (const key of keys) {
    const pk = registry.get(key);
    if (!pk) continue;
    const n = names(key);
    const log = obj(m, n.log);
    const track = obj(m, n.track);
    const cols = pk.map(quote);
    const fields = ['_sl_deleted', '_sl_origin', '_sl_changed_at'].map(quote);
    for (;;) {
      // The latest committed change of each row, numbered in log order.
      const done = await db.rows<{ taken: number; numbered: number }>(
        `DECLARE @b TABLE ([seq] bigint PRIMARY KEY);
         INSERT INTO @b ([seq]) SELECT TOP (${ASSIGN_CHUNK}) [seq] FROM ${log} WITH (READCOMMITTEDLOCK, READPAST) ORDER BY [seq];
         WITH latest AS (
           SELECT ${cols.map((c) => `l.${c}`).join(', ')}, l.[seq], ${fields.map((f) => `l.${f}`).join(', ')},
                  ROW_NUMBER() OVER (PARTITION BY ${cols.map((c) => `l.${c}`).join(', ')} ORDER BY l.[seq] DESC) AS [_sl_rn]
           FROM ${log} l WITH (READCOMMITTEDLOCK, READPAST) JOIN @b b ON b.[seq] = l.[seq]),
         n AS (SELECT ${cols.join(', ')}, CAST(@p1 AS bigint) + ROW_NUMBER() OVER (ORDER BY [seq]) AS [_sl_version], ${fields.join(', ')} FROM latest WHERE [_sl_rn] = 1)
         MERGE ${track} WITH (HOLDLOCK) AS t USING n ON ${cols.map((c) => `t.${c} = n.${c}`).join(' AND ')}
         WHEN MATCHED THEN UPDATE SET t.[_sl_version] = n.[_sl_version], ${fields.map((f) => `t.${f} = n.${f}`).join(', ')}
         WHEN NOT MATCHED THEN INSERT (${[...cols, '[_sl_version]', ...fields].join(', ')}) VALUES (${[...cols, '[_sl_version]', ...fields].map((c) => `n.${c}`).join(', ')});
         DECLARE @numbered int = @@ROWCOUNT;
         DELETE l FROM ${log} l WITH (ROWLOCK, READCOMMITTEDLOCK, READPAST) JOIN @b b ON b.[seq] = l.[seq];
         SELECT (SELECT COUNT(*) FROM @b) AS taken, @numbered AS numbered;`,
        values(version),
      );
      version += Number(done[0]?.numbered ?? 0);
      if (Number(done[0]?.taken ?? 0) < ASSIGN_CHUNK) break;
    }
  }
  await db.run(`UPDATE ${obj(m, '_sl_state')} SET [version] = CASE WHEN [version] > @p1 THEN [version] ELSE @p1 END WHERE [id] = 1`, values(version));
}

/** Takes the next version for something other than a change (a table's installation). */
async function nextVersion(db: Db, m: Meta): Promise<number> {
  const row = await db.rows<{ version: bigint }>(`UPDATE ${obj(m, '_sl_state')} SET [version] = [version] + 1 OUTPUT inserted.[version] WHERE [id] = 1`);
  return Number(row[0]?.version ?? 0);
}

/** A key for a table's objects: schema (unless the default) and name as an identifier, lower case, made unique. */
async function freeKey(db: Db, m: Meta, table: { schema: string; name: string }): Promise<string> {
  const base = `${table.schema.toLowerCase() === m.defaultSchema.toLowerCase() ? '' : `${table.schema}_`}${table.name}`
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .slice(0, 90);
  for (let i = 1; ; i++) {
    const key = i === 1 ? base : `${base}_${i}`;
    const n = names(key);
    const used =
      (await db.rows(`SELECT 1 AS x FROM ${obj(m, '_sl_tables')} WHERE LOWER([track_key]) = @p1`, values(key))).length > 0 ||
      (await db.rows(`SELECT 1 AS x FROM sys.objects WHERE (schema_id = SCHEMA_ID(@p1) AND LOWER(name) IN (@p2, @p3)) OR (type = 'TR' AND LOWER(name) = @p4)`, values(m.schema, n.log, n.track, n.trigger)))
        .length > 0;
    if (!used) return key;
  }
}

async function dropObjects(db: Db, m: Meta, key: string) {
  const n = names(key);
  // The trigger first: no application write may meet a trigger whose log is gone.
  const triggers = await db.rows<{ s: string }>(`SELECT OBJECT_SCHEMA_NAME(object_id) AS s FROM sys.triggers WHERE parent_class = 1 AND name = @p1`, values(n.trigger));
  for (const t of triggers) await db.run(`DROP TRIGGER IF EXISTS ${qualified(t.s, n.trigger)}`);
  await db.run(`DROP TABLE IF EXISTS ${obj(m, n.log)}`);
  await db.run(`DROP TABLE IF EXISTS ${obj(m, n.track)}`);
}

/** Whether the trigger can write the logs by ownership chaining (the table's owner owns the meta schema). */
async function chained(db: Db, m: Meta, owner: number): Promise<boolean> {
  const meta = (await db.rows<{ owner: number }>('SELECT principal_id AS owner FROM sys.schemas WHERE name = @p1', values(m.schema)))[0];
  return meta?.owner === owner;
}

/** Installs (or repairs) a table's tracking. In one transaction: SQL Server's DDL is transactional. */
export async function installTracking(db: Db, m: Meta, table: TableRef) {
  if (table.name.toLowerCase().startsWith(META_PREFIX)) throw new DialectError('table_missing', `${table.name} is one of sync-link's own tables`);
  const schema = schemaOf(m, table);
  if (schema.toLowerCase() === m.schema.toLowerCase()) throw new DialectError('table_missing', `${schema}.${table.name} is in sync-link's own schema`);
  await lockSetup(db, m);
  const pk = await primaryKey(db, { schema, name: table.name });
  if (!pk) throw new DialectError('table_missing', `Table ${schema}.${table.name} does not exist`);
  if (pk.columns.length === 0) throw new DialectError('no_primary_key', `Table ${schema}.${table.name} has no primary key, so its rows cannot be identified`);
  if (pk.columns.some((c) => c.name.toLowerCase().startsWith(META_PREFIX))) {
    throw new DialectError('no_primary_key', `The primary key of ${table.name} has a column starting with ${META_PREFIX}, which sync-link reserves`);
  }
  await ensureBase(db, m);
  const t = { schema: pk.table.schema, name: pk.table.name };
  const existing = (await db.rows<RegistryRow>(`SELECT * FROM ${obj(m, '_sl_tables')} WHERE [table_schema] = @p1 AND [table_name] = @p2`, values(t.schema, t.name)))[0];
  const key = existing?.track_key ?? (await freeKey(db, m, t));
  await dropObjects(db, m, key);

  const n = names(key);
  const keyNames = pk.columns.map((c) => c.name);
  const keyColumns = pk.columns.map(columnDefinition).join(', ');
  const fields = '[_sl_deleted] bit NOT NULL, [_sl_origin] nvarchar(255) NULL, [_sl_changed_at] datetime2(3) NOT NULL';
  await db.run(
    `CREATE TABLE ${obj(m, n.log)} ([seq] bigint NOT NULL CONSTRAINT ${quote(`${n.log}_seq`)} DEFAULT (NEXT VALUE FOR ${obj(m, SEQUENCE)}), ` +
      `${keyColumns}, ${fields}, CONSTRAINT ${quote(`${n.log}_pk`)} PRIMARY KEY CLUSTERED ([seq]))`,
  );
  // Many rows written in one transaction must not lock the whole log: other writers would wait.
  await db.run(`ALTER TABLE ${obj(m, n.log)} SET (LOCK_ESCALATION = DISABLE)`);
  await db.run(
    `CREATE TABLE ${obj(m, n.track)} (${keyColumns}, [_sl_version] bigint NOT NULL, ${fields}, ` +
      `CONSTRAINT ${quote(`${n.track}_pk`)} PRIMARY KEY (${keyNames.map(quote).join(', ')}))`,
  );
  await db.run(`CREATE INDEX ${quote(`${n.track}_version`)} ON ${obj(m, n.track)} ([_sl_version])`);
  // CREATE TRIGGER must be a batch of its own.
  await db.run(triggerText(m, key, t, keyNames, await chained(db, m, pk.table.owner)));

  // Every (re)installation gets a version of its own: devices see from `sinceVersion` that changes
  // may have been missed (writes while the trigger was missing) and load the table again.
  const version = await nextVersion(db, m);
  const v = values(t.schema, t.name, key, JSON.stringify(keyNames), version, new Date().toISOString());
  if (existing) {
    await db.run(`UPDATE ${obj(m, '_sl_tables')} SET [track_key] = @p3, [key_columns] = @p4, [since_version] = @p5, [installed_at] = @p6 WHERE [table_schema] = @p1 AND [table_name] = @p2`, v);
  } else {
    await db.run(`INSERT INTO ${obj(m, '_sl_tables')} ([table_schema], [table_name], [track_key], [key_columns], [since_version], [installed_at]) VALUES (@p1, @p2, @p3, @p4, @p5, @p6)`, v);
  }
}

export async function uninstallTracking(db: Db, m: Meta, table: TableRef) {
  if (!(await exists(db, m, '_sl_tables'))) return;
  await lockSetup(db, m);
  const row = (await db.rows<RegistryRow>(`SELECT * FROM ${obj(m, '_sl_tables')} WHERE [table_schema] = @p1 AND [table_name] = @p2`, values(schemaOf(m, table), table.name)))[0];
  if (!row) return;
  await dropObjects(db, m, row.track_key);
  await db.run(`DELETE FROM ${obj(m, '_sl_tables')} WHERE [table_schema] = @p1 AND [table_name] = @p2`, values(row.table_schema, row.table_name));
}

/** Drops every sync-link object: triggers first, so no application write ever meets a half-removed setup. */
export async function removeTracking(db: Db, m: Meta) {
  await lockSetup(db, m);
  // sync-link's triggers: named _sl_..., writing to a log in the meta schema.
  const triggers = await db.rows<{ s: string; name: string; body: string | null }>(
    `SELECT OBJECT_SCHEMA_NAME(object_id) AS s, name, OBJECT_DEFINITION(object_id) AS body FROM sys.triggers WHERE parent_class = 1 AND name LIKE '!_sl!_%' ESCAPE '!'`,
  );
  for (const t of triggers) {
    if (t.body?.includes(`${quote(m.schema)}.[${META_PREFIX}log_`)) await db.run(`DROP TRIGGER IF EXISTS ${qualified(t.s, t.name)}`);
  }
  if ((await db.rows<{ id: number | null }>('SELECT SCHEMA_ID(@p1) AS id', values(m.schema)))[0]?.id == null) return;
  const created = (await exists(db, m, '_sl_meta')) ? (await db.rows(`SELECT 1 AS x FROM ${obj(m, '_sl_meta')} WHERE [key] = N'created_schema'`)).length > 0 : false;
  const tables = await db.rows<{ name: string }>(`SELECT name FROM sys.tables WHERE schema_id = SCHEMA_ID(@p1) AND name LIKE '!_sl!_%' ESCAPE '!'`, values(m.schema));
  for (const t of tables) await db.run(`DROP TABLE IF EXISTS ${obj(m, t.name)}`);
  await db.run(`DROP SEQUENCE IF EXISTS ${obj(m, SEQUENCE)}`);
  if (created) {
    const left = await db.rows(`SELECT TOP (1) 1 AS x FROM sys.objects WHERE schema_id = SCHEMA_ID(@p1)`, values(m.schema));
    if (left.length === 0) await db.run(`EXEC (${literal(`DROP SCHEMA ${quote(m.schema)}`)})`);
  }
}

export async function trackingStatus(db: Db, m: Meta): Promise<TrackingInfo> {
  // A fixed number of round trips, however many tables are tracked (the server asks at every handshake).
  const [tables, owners, metaRows, stateRows, registryRows] = await db.sets(
    [
      PRESENT_SQL('@p1'),
      'SELECT principal_id AS owner FROM sys.schemas WHERE name = @p1',
      ifThere('@p2', `SELECT [key], [value] FROM ${obj(m, '_sl_meta')}`),
      ifThere('@p3', `SELECT [version] FROM ${obj(m, '_sl_state')} WHERE [id] = 1`),
      ifThere('@p4', `SELECT * FROM ${obj(m, '_sl_tables')} ORDER BY [table_schema], [table_name]`),
    ].join(';\n'),
    values(m.schema, obj(m, '_sl_meta'), obj(m, '_sl_state'), obj(m, '_sl_tables')),
  );
  const present = presentSet(tables);
  const has = (name: string) => present.has(name.toLowerCase());
  if (!has('_sl_meta')) {
    return { installed: false, installationId: null, version: null, objectsVersion: null, prunedVersion: 0, problem: null, tables: [] };
  }
  const metaOwner = owners?.[0]?.owner as number | undefined;
  const meta = new Map((metaRows ?? []).map((r) => [String(r.key), String(r.value)]));
  const stateRow = has('_sl_state') ? stateRows?.[0] : undefined;
  const version = stateRow ? Number(stateRow.version) : undefined;
  const objectsVersion = Number(meta.get('objects_version') ?? 0);
  let problem: string | null = null;
  if (objectsVersion > OBJECTS_VERSION) problem = `sync-link's objects are of a newer sync-link version (${objectsVersion}).`;
  else if (version === undefined) problem = 'The change counter (_sl_state) is missing: changes are not numbered. Repairing a table creates it again.';

  const registered = has('_sl_tables');
  if (!problem && !registered) problem = 'The list of tracked tables (_sl_tables) is missing.';
  const registry = (registered ? (registryRows ?? []) : []) as unknown as RegistryRow[];
  const details = await tableDetails(db, m, registry, has);

  const tables_: TrackedTableInfo[] = registry.map((r, i) => {
    const keyColumns = JSON.parse(r.key_columns) as string[];
    const n = names(r.track_key);
    const d = details[i]!;
    const tracked = has(n.track) && has(n.log);
    let state: TrackingState = 'ok';
    if (!d.table) state = 'table_missing';
    else if (JSON.stringify(d.key) !== r.key_columns) state = 'key_changed';
    else if (!tracked || !d.trigger || d.trigger.disabled || d.trigger.body !== triggerText(m, r.track_key, d.table, keyColumns, metaOwner === d.table.owner)) {
      state = 'triggers_missing';
    }
    const sinceVersion = r.since_version === null ? -1 : Number(r.since_version);
    return { schema: r.table_schema, name: r.table_name, state, keyColumns, sinceVersion, installedAt: r.installed_at, lastChangeAt: d.lastChangeAt, deletedRows: d.deletedRows };
  });

  const prunedVersion = Number(meta.get('pruned_version') ?? 0);
  return { installed: true, installationId: meta.get('installation_id') ?? null, version: version ?? null, objectsVersion, prunedVersion, problem, tables: tables_ };
}

interface TableDetails {
  table: TableInfo | null;
  /** Primary key columns, in key order. */
  key: string[];
  trigger: { body: string | null; disabled: boolean } | null;
  lastChangeAt: string | null;
  deletedRows: number;
}

/** Of each registered table: the table, its primary key, its trigger, and its tracking table's last change; one round trip per 500 tables. */
async function tableDetails(db: Db, m: Meta, registry: RegistryRow[], has: (name: string) => boolean): Promise<TableDetails[]> {
  const out: TableDetails[] = registry.map(() => ({ table: null, key: [], trigger: null, lastChangeAt: null, deletedRows: 0 }));
  for (let from = 0; from < registry.length; from += 500) {
    const chunk = registry.slice(from, from + 500);
    const list = chunk.map((_, i) => `(${from + i}, @p${2 * i + 1}, @p${2 * i + 2})`).join(', ');
    const stats = chunk
      .map((r, i) => ({ i: from + i, track: names(r.track_key).track }))
      .filter((x) => has(x.track))
      .map((x) => `SELECT ${x.i} AS i, ${changedAtExpr('MAX([_sl_changed_at])')} AS last, SUM(CAST([_sl_deleted] AS int)) AS deleted FROM ${obj(m, x.track)}`);
    const [columns, triggers, changes] = await db.sets(
      [
        `SELECT v.i, t.object_id AS id, s.name AS [schema], t.name AS name, COALESCE(t.principal_id, s.principal_id) AS owner, c.name AS col
         FROM (VALUES ${list}) v(i, q, trg)
         JOIN sys.tables t ON t.object_id = OBJECT_ID(v.q)
         JOIN sys.schemas s ON s.schema_id = t.schema_id
         LEFT JOIN sys.indexes x ON x.object_id = t.object_id AND x.is_primary_key = 1
         LEFT JOIN sys.index_columns ic ON ic.object_id = x.object_id AND ic.index_id = x.index_id AND ic.key_ordinal > 0
         LEFT JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
         ORDER BY v.i, ic.key_ordinal`,
        `SELECT v.i, tg.is_disabled AS disabled, OBJECT_DEFINITION(tg.object_id) AS body
         FROM (VALUES ${list}) v(i, q, trg) JOIN sys.triggers tg ON tg.parent_id = OBJECT_ID(v.q) AND tg.name = v.trg`,
        ...(stats.length > 0 ? [stats.join('\nUNION ALL\n')] : []),
      ].join(';\n'),
      values(...chunk.flatMap((r) => [qualified(r.table_schema, r.table_name), names(r.track_key).trigger])),
    );
    for (const r of columns ?? []) {
      const d = out[Number(r.i)]!;
      d.table ??= { id: Number(r.id), schema: String(r.schema), name: String(r.name), owner: Number(r.owner) };
      if (r.col !== null) d.key.push(String(r.col));
    }
    for (const r of triggers ?? []) out[Number(r.i)]!.trigger = { body: (r.body as string | null) ?? null, disabled: Boolean(r.disabled) };
    for (const r of changes ?? []) {
      const d = out[Number(r.i)]!;
      d.lastChangeAt = isoTime(r.last);
      d.deletedRows = Number(r.deleted ?? 0);
    }
  }
  return out;
}

/**
 * Removes recorded deletes up to `upTo` from every tracking table and notes the version in
 * _sl_meta (pruned_version only grows). Only sync-link's own tables are written.
 */
export async function pruneDeleted(db: Db, m: Meta, upTo: number): Promise<number> {
  if (!(await exists(db, m, '_sl_meta')) || !(await exists(db, m, '_sl_tables'))) return 0;
  let removed = 0;
  for (const k of await trackKeys(db, m)) {
    removed += await db.run(`DELETE FROM ${obj(m, names(k).track)} WHERE [_sl_deleted] = 1 AND [_sl_version] <= @p1`, values(upTo));
  }
  const current = Number((await db.rows<{ value: string }>(`SELECT [value] FROM ${obj(m, '_sl_meta')} WITH (UPDLOCK, HOLDLOCK) WHERE [key] = N'pruned_version'`))[0]?.value ?? -1);
  if (current < 0) await db.run(`INSERT INTO ${obj(m, '_sl_meta')} ([key], [value]) VALUES (N'pruned_version', @p1)`, values(String(upTo)));
  else if (upTo > current) await db.run(`UPDATE ${obj(m, '_sl_meta')} SET [value] = @p1 WHERE [key] = N'pruned_version'`, values(String(upTo)));
  return removed;
}

/** The counter, and which tracked tables changed after a version by whom (at most 100 origins per table). */
export async function changedSince(db: Db, m: Meta, after: number): Promise<ChangeSummary> {
  // Two round trips: what is there with the counter, then the origins of every changed table at once.
  const [tables, stateRows, metaRows, registryRows] = await db.sets(
    [
      PRESENT_SQL('@p1'),
      ifThere('@p2', `SELECT [version] FROM ${obj(m, '_sl_state')} WHERE [id] = 1`),
      ifThere('@p3', `SELECT [value] FROM ${obj(m, '_sl_meta')} WHERE [key] = N'installation_id'`),
      ifThere('@p4', `SELECT [table_schema], [table_name], [track_key] FROM ${obj(m, '_sl_tables')}`),
    ].join(';\n'),
    values(m.schema, obj(m, '_sl_state'), obj(m, '_sl_meta'), obj(m, '_sl_tables')),
  );
  const present = presentSet(tables);
  if (!present.has('_sl_state') || !present.has('_sl_meta')) return { version: null, installationId: null, tables: [] };
  const v = stateRows?.[0]?.version;
  const version = v === undefined || v === null ? null : Number(v);
  const installationId = (metaRows?.[0]?.value as string | undefined) ?? null;
  const summary: ChangeSummary['tables'] = [];
  const registry = (present.has('_sl_tables') ? (registryRows ?? []) : []).filter((r) => present.has(names(String(r.track_key)).track.toLowerCase()));
  if (version !== null && version > after && registry.length > 0) {
    let rows: Record<string, unknown>[];
    try {
      rows = await db.rows<Record<string, unknown>>(
        registry
          .map((r, i) => `SELECT ${i} AS i, o FROM (SELECT DISTINCT TOP (100) [_sl_origin] AS o FROM ${obj(m, names(String(r.track_key)).track)} WHERE [_sl_version] > @p1) x${i}`)
          .join('\nUNION ALL\n'),
        values(after),
      );
    } catch (err) {
      // A repair dropped a tracking table meanwhile: the next look sees it again.
      if (missingTable(err)) return { version, installationId, tables: [] };
      throw err;
    }
    registry.forEach((r, i) => {
      const origins = rows.filter((x) => Number(x.i) === i).map((x) => (x.o as string | null) ?? null);
      if (origins.length > 0) summary.push({ table: { schema: String(r.table_schema), name: String(r.table_name) }, origins });
    });
  }
  return { version, installationId, tables: summary };
}

/** The tracking table of a registered table, or null. */
export async function trackOf(db: Db, m: Meta, table: TableRef): Promise<string | null> {
  const found = await db.rows<{ track_key: string; id: number | null }>(
    ifThere(
      '@p1',
      `SELECT [track_key], OBJECT_ID(QUOTENAME(@p4) + N'.' + QUOTENAME(N'${names('').track}' + [track_key]), 'U') AS id FROM ${obj(m, '_sl_tables')} WHERE [table_schema] = @p2 AND [table_name] = @p3`,
    ),
    values(obj(m, '_sl_tables'), schemaOf(m, table), table.name, m.schema),
  );
  const row = found[0];
  if (!row?.track_key || row.id === null || row.id === undefined) return null;
  return obj(m, names(row.track_key).track);
}
