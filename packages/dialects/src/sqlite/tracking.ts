import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { TrackedTableInfo, TrackingInfo, TrackingState } from '@sync-link/protocol';
import { DialectError, META_PREFIX, type ChangeSummary, type TableRef } from '../types';

/**
 * Change tracking in a SQLite database that other applications write to.
 *
 * Objects (all `_sl_*`):
 * - `_sl_meta` (key, value): installation id, version of these objects
 * - `_sl_state` (one row): the change counter, and the origin of the writing transaction
 * - `_sl_tables`: the tracked tables
 * - per tracked table `_sl_track_<key>`: one row per changed row (key columns, the version of its
 *   last change, deleted, origin, time), and the triggers `_sl_ins_<key>`, `_sl_upd_<key>`, `_sl_del_<key>`
 *
 * The triggers must never make another application's write fail. So they use no conflict clause
 * (an outer `INSERT OR IGNORE` would replace it): a row is deleted from the tracking table and
 * inserted again. And without the counter row they record nothing instead of failing.
 *
 * Origin: sync-link sets `_sl_state.origin` inside its own write transaction and clears it before
 * committing (`withOrigin`). SQLite runs one write transaction at a time, so every other writer sees NULL.
 */

/** Version of the objects above; changing them needs an upgrade step in `ensureBase`. */
export const OBJECTS_VERSION = 1;

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const now = () => new Date().toISOString();

interface RegistryRow {
  table_name: string;
  track_key: string;
  key_columns: string;
  since_version: number;
  installed_at: string;
}

export const exists = (db: Database.Database, type: 'table' | 'trigger', name: string) =>
  db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get(type, name) !== undefined;

/** The primary key columns of a table, in key order; null if the table does not exist. */
function primaryKey(db: Database.Database, table: string): { name: string; type: string }[] | null {
  const found = db.prepare(`SELECT 1 FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name = ?`).get(table);
  if (!found) return null;
  const columns = db.prepare('SELECT name, type, pk FROM pragma_table_xinfo(?)').all(table) as { name: string; type: string; pk: number }[];
  return columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
}

export const names = (key: string) => ({
  track: `${META_PREFIX}track_${key}`,
  index: `${META_PREFIX}track_${key}_version`,
  insert: `${META_PREFIX}ins_${key}`,
  update: `${META_PREFIX}upd_${key}`,
  delete: `${META_PREFIX}del_${key}`,
});

/** The three triggers of a table, as their CREATE statements (SQLite keeps this text as it is). */
export function triggerSql(table: string, key: string, pk: string[]): { name: string; sql: string }[] {
  const n = names(key);
  const t = quote(table);
  const track = quote(n.track);
  const columns = [...pk.map(quote), '"_sl_version"', '"_sl_deleted"', '"_sl_origin"', '"_sl_changed_at"'].join(', ');
  const bump = (when: string) => `UPDATE "_sl_state" SET "version" = "version" + 1 WHERE "id" = 1${when};`;
  const record = (row: 'NEW' | 'OLD', deleted: 0 | 1, when: string) =>
    `DELETE FROM ${track} WHERE ${pk.map((c) => `${quote(c)} IS ${row}.${quote(c)}`).join(' AND ')}${when};\n` +
    `  INSERT INTO ${track} (${columns}) SELECT ${pk.map((c) => `${row}.${quote(c)}`).join(', ')}, "version", ${deleted}, "origin", ` +
    `strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM "_sl_state" WHERE "id" = 1${when};`;
  // A changed key: the old key is deleted, the new one changed.
  const keyChanged = ` AND (${pk.map((c) => `OLD.${quote(c)} IS NOT NEW.${quote(c)}`).join(' OR ')})`;
  const create = (name: string, event: string, body: string) => `CREATE TRIGGER ${quote(name)} AFTER ${event} ON ${t} FOR EACH ROW BEGIN\n  ${body}\nEND`;
  return [
    { name: n.insert, sql: create(n.insert, 'INSERT', `${bump('')}\n  ${record('NEW', 0, '')}`) },
    {
      name: n.update,
      sql: create(n.update, 'UPDATE', `${bump(keyChanged)}\n  ${record('OLD', 1, keyChanged)}\n  ${bump('')}\n  ${record('NEW', 0, '')}`),
    },
    { name: n.delete, sql: create(n.delete, 'DELETE', `${bump('')}\n  ${record('OLD', 1, '')}`) },
  ];
}

/** Creates (or completes) the base objects. */
function ensureBase(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS "_sl_meta" ("key" TEXT PRIMARY KEY NOT NULL, "value" TEXT NOT NULL)`);
  const installed = Number((db.prepare(`SELECT "value" FROM "_sl_meta" WHERE "key" = 'objects_version'`).get() as { value: string } | undefined)?.value ?? 0);
  if (installed > OBJECTS_VERSION) {
    throw new DialectError('db_unavailable', `sync-link's objects in the database are of a newer sync-link version (${installed}); update sync-link.`);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS "_sl_state" ("id" INTEGER PRIMARY KEY CHECK ("id" = 1), "version" INTEGER NOT NULL, "origin" TEXT)`);
  db.exec(
    `CREATE TABLE IF NOT EXISTS "_sl_tables" ("table_name" TEXT PRIMARY KEY NOT NULL, "track_key" TEXT NOT NULL UNIQUE, ` +
      `"key_columns" TEXT NOT NULL, "since_version" INTEGER NOT NULL, "installed_at" TEXT NOT NULL)`,
  );
  if (!db.prepare('SELECT 1 FROM "_sl_state" WHERE "id" = 1').get()) {
    // A lost counter row starts after every recorded change: versions never go back.
    db.prepare('INSERT INTO "_sl_state" ("id", "version", "origin") VALUES (1, ?, NULL)').run(highestRecorded(db));
  }
  const set = db.prepare(`INSERT OR IGNORE INTO "_sl_meta" ("key", "value") VALUES (?, ?)`);
  set.run('installation_id', randomUUID());
  set.run('installed_at', now());
  db.prepare(`INSERT OR REPLACE INTO "_sl_meta" ("key", "value") VALUES ('objects_version', ?)`).run(String(OBJECTS_VERSION));
}

/** The highest version in use: recorded changes, and the versions tables were installed at. */
function highestRecorded(db: Database.Database): number {
  let highest = (db.prepare('SELECT max("since_version") FROM "_sl_tables"').pluck().get() as number | null) ?? 0;
  for (const r of db.prepare('SELECT "track_key" FROM "_sl_tables"').all() as { track_key: string }[]) {
    const track = names(r.track_key).track;
    if (!exists(db, 'table', track)) continue;
    const v = db.prepare(`SELECT max("_sl_version") FROM ${quote(track)}`).pluck().get() as number | null;
    highest = Math.max(highest, v ?? 0);
  }
  return highest;
}

/** A key for a table's objects: its name as an identifier, made unique. */
function freeKey(db: Database.Database, table: string): string {
  const base = table.replace(/[^A-Za-z0-9_]/g, '_');
  for (let i = 1; ; i++) {
    const key = i === 1 ? base : `${base}_${i}`;
    const n = names(key);
    const used =
      db.prepare('SELECT 1 FROM "_sl_tables" WHERE lower("track_key") = lower(?)').get(key) !== undefined ||
      db.prepare('SELECT 1 FROM sqlite_master WHERE lower(name) IN (lower(?), lower(?), lower(?), lower(?))').get(n.track, n.insert, n.update, n.delete) !== undefined;
    if (!used) return key;
  }
}

function dropObjects(db: Database.Database, key: string) {
  const n = names(key);
  for (const trigger of [n.insert, n.update, n.delete]) db.exec(`DROP TRIGGER IF EXISTS ${quote(trigger)}`);
  db.exec(`DROP TABLE IF EXISTS ${quote(n.track)}`);
}

export function installTracking(db: Database.Database, table: TableRef) {
  const name = table.name;
  db.transaction(() => {
    if (name.toLowerCase().startsWith(META_PREFIX)) throw new DialectError('table_missing', `${name} is one of sync-link's own tables`);
    const pk = primaryKey(db, name);
    if (!pk) throw new DialectError('table_missing', `Table ${name} does not exist`);
    if (pk.length === 0) throw new DialectError('no_primary_key', `Table ${name} has no primary key, so its rows cannot be identified`);
    if (pk.some((c) => c.name.toLowerCase().startsWith(META_PREFIX))) {
      throw new DialectError('no_primary_key', `The primary key of ${name} has a column starting with ${META_PREFIX}, which sync-link reserves`);
    }
    ensureBase(db);
    const existing = db.prepare('SELECT * FROM "_sl_tables" WHERE "table_name" = ?').get(name) as RegistryRow | undefined;
    const key = existing?.track_key ?? freeKey(db, name);
    dropObjects(db, key);

    const n = names(key);
    const keyColumns = pk.map((c) => `${quote(c.name)} ${c.type}`.trim()).join(', ');
    db.exec(
      `CREATE TABLE ${quote(n.track)} (${keyColumns}, "_sl_version" INTEGER NOT NULL, "_sl_deleted" INTEGER NOT NULL, ` +
        `"_sl_origin" TEXT, "_sl_changed_at" TEXT NOT NULL, PRIMARY KEY (${pk.map((c) => quote(c.name)).join(', ')}))`,
    );
    db.exec(`CREATE INDEX ${quote(n.index)} ON ${quote(n.track)} ("_sl_version")`);
    for (const trigger of triggerSql(name, key, pk.map((c) => c.name))) db.exec(trigger.sql);

    // Every (re)installation gets a version of its own: devices see from `sinceVersion` that changes
    // may have been missed (writes while the triggers were missing) and load the table again.
    const version = db.prepare('UPDATE "_sl_state" SET "version" = "version" + 1 WHERE "id" = 1 RETURNING "version"').pluck().get() as number;
    db.prepare(
      'INSERT OR REPLACE INTO "_sl_tables" ("table_name", "track_key", "key_columns", "since_version", "installed_at") VALUES (?, ?, ?, ?, ?)',
    ).run(name, key, JSON.stringify(pk.map((c) => c.name)), version, now());
  }).immediate();
}

export function uninstallTracking(db: Database.Database, table: TableRef) {
  if (!exists(db, 'table', '_sl_tables')) return;
  db.transaction(() => {
    const row = db.prepare('SELECT * FROM "_sl_tables" WHERE "table_name" = ?').get(table.name) as RegistryRow | undefined;
    if (!row) return;
    dropObjects(db, row.track_key);
    db.prepare('DELETE FROM "_sl_tables" WHERE "table_name" = ?').run(table.name);
  }).immediate();
}

/** Drops every `_sl_*` object: triggers first, so no application write ever meets a half-removed setup. */
export function removeTracking(db: Database.Database) {
  db.transaction(() => {
    const objects = db
      .prepare(`SELECT type, name FROM sqlite_master WHERE name LIKE '\\_sl\\_%' ESCAPE '\\' AND type IN ('trigger', 'table') ORDER BY type = 'table'`)
      .all() as { type: 'trigger' | 'table'; name: string }[];
    for (const o of objects) db.exec(`DROP ${o.type === 'trigger' ? 'TRIGGER' : 'TABLE'} IF EXISTS ${quote(o.name)}`);
  }).immediate();
}

export function trackingStatus(db: Database.Database): TrackingInfo {
  if (!exists(db, 'table', '_sl_meta')) {
    return { installed: false, installationId: null, version: null, objectsVersion: null, prunedVersion: 0, problem: null, tables: [] };
  }
  const meta = new Map((db.prepare('SELECT "key", "value" FROM "_sl_meta"').all() as { key: string; value: string }[]).map((r) => [r.key, r.value]));
  const version = exists(db, 'table', '_sl_state') ? (db.prepare('SELECT "version" FROM "_sl_state" WHERE "id" = 1').pluck().get() as number | undefined) : undefined;
  const objectsVersion = Number(meta.get('objects_version') ?? 0);
  let problem: string | null = null;
  if (objectsVersion > OBJECTS_VERSION) problem = `sync-link's objects are of a newer sync-link version (${objectsVersion}).`;
  else if (version === undefined) problem = 'The change counter (_sl_state) is missing: no changes are recorded. Repairing a table creates it again.';

  const registry = exists(db, 'table', '_sl_tables') ? (db.prepare('SELECT * FROM "_sl_tables" ORDER BY "table_name"').all() as RegistryRow[]) : [];
  if (!problem && !exists(db, 'table', '_sl_tables')) problem = 'The list of tracked tables (_sl_tables) is missing.';
  const triggerText = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ? AND tbl_name = ?`).pluck();

  const tables = registry.map((r): TrackedTableInfo => {
    const keyColumns = JSON.parse(r.key_columns) as string[];
    const n = names(r.track_key);
    const pk = primaryKey(db, r.table_name);
    let state: TrackingState = 'ok';
    if (!pk) state = 'table_missing';
    else if (JSON.stringify(pk.map((c) => c.name)) !== r.key_columns) state = 'key_changed';
    else if (!exists(db, 'table', n.track) || triggerSql(r.table_name, r.track_key, keyColumns).some((t) => triggerText.get(t.name, r.table_name) !== t.sql)) {
      state = 'triggers_missing';
    }
    const tracked = exists(db, 'table', n.track);
    const lastChangeAt = tracked
      ? ((db.prepare(`SELECT "_sl_changed_at" FROM ${quote(n.track)} ORDER BY "_sl_version" DESC LIMIT 1`).pluck().get() as string | undefined) ?? null)
      : null;
    const deletedRows = tracked ? (db.prepare(`SELECT count(*) FROM ${quote(n.track)} WHERE "_sl_deleted" = 1`).pluck().get() as number) : 0;
    return { schema: null, name: r.table_name, state, keyColumns, sinceVersion: r.since_version, installedAt: r.installed_at, lastChangeAt, deletedRows };
  });

  const prunedVersion = Number(meta.get('pruned_version') ?? 0);
  return { installed: true, installationId: meta.get('installation_id') ?? null, version: version ?? null, objectsVersion, prunedVersion, problem, tables };
}

/**
 * Removes recorded deletes up to `upTo` from every tracking table and notes the version in
 * _sl_meta (pruned_version only grows). Only sync-link's own tables are written; one short
 * transaction. Without tracking objects it does nothing.
 */
export function pruneDeleted(db: Database.Database, upTo: number): number {
  if (!exists(db, 'table', '_sl_meta') || !exists(db, 'table', '_sl_tables')) return 0;
  return db
    .transaction(() => {
      let removed = 0;
      for (const r of db.prepare('SELECT "track_key" FROM "_sl_tables"').all() as { track_key: string }[]) {
        const track = names(r.track_key).track;
        if (!exists(db, 'table', track)) continue;
        removed += db.prepare(`DELETE FROM ${quote(track)} WHERE "_sl_deleted" = 1 AND "_sl_version" <= ?`).run(upTo).changes;
      }
      const before = Number((db.prepare(`SELECT "value" FROM "_sl_meta" WHERE "key" = 'pruned_version'`).pluck().get() as string | undefined) ?? 0);
      if (upTo > before) db.prepare(`INSERT OR REPLACE INTO "_sl_meta" ("key", "value") VALUES ('pruned_version', ?)`).run(String(upTo));
      return removed;
    })
    .immediate();
}

/** The counter, and which tracked tables changed after a version by whom (at most 100 origins per table). */
export function changedSince(db: Database.Database, after: number): ChangeSummary {
  if (!exists(db, 'table', '_sl_state') || !exists(db, 'table', '_sl_meta')) return { version: null, installationId: null, tables: [] };
  const version = (db.prepare('SELECT "version" FROM "_sl_state" WHERE "id" = 1').pluck().get() as number | undefined) ?? null;
  const installationId = (db.prepare(`SELECT "value" FROM "_sl_meta" WHERE "key" = 'installation_id'`).pluck().get() as string | undefined) ?? null;
  const tables: ChangeSummary['tables'] = [];
  if (version !== null && version > after && exists(db, 'table', '_sl_tables')) {
    for (const r of db.prepare('SELECT "table_name", "track_key" FROM "_sl_tables"').all() as { table_name: string; track_key: string }[]) {
      const track = names(r.track_key).track;
      if (!exists(db, 'table', track)) continue;
      const origins = db.prepare(`SELECT DISTINCT "_sl_origin" FROM ${quote(track)} WHERE "_sl_version" > ? LIMIT 100`).pluck().all(after) as (string | null)[];
      if (origins.length > 0) tables.push({ table: { schema: null, name: r.table_name }, origins });
    }
  }
  return { version, installationId, tables };
}

/**
 * Runs `work` in one write transaction whose changes are recorded with this origin (a device id),
 * so the device is not sent its own changes back. Without tracking objects it just runs it.
 */
export function withOrigin<T>(db: Database.Database, origin: string, work: () => T): T {
  const tracked = exists(db, 'table', '_sl_state');
  return db
    .transaction(() => {
      if (tracked) db.prepare('UPDATE "_sl_state" SET "origin" = ? WHERE "id" = 1').run(origin);
      const result = work();
      if (tracked) db.prepare('UPDATE "_sl_state" SET "origin" = NULL WHERE "id" = 1').run();
      return result;
    })
    .immediate();
}
