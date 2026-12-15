import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDialect, DialectError } from '../src';
import type { SqliteDialect } from '../src/sqlite';

const SAMPLE = fs.readFileSync(path.resolve(__dirname, '../../../samples/sample.sql'), 'utf8');

let dir: string;
let dialect: SqliteDialect | undefined;
/** Another application writing to the same file. */
let app: Database.Database | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-link-tracking-'));
});
afterEach(async () => {
  app?.close();
  app = undefined;
  await dialect?.close();
  dialect = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function setUp(extraSql = '') {
  const file = path.join(dir, 'sample.db');
  const db = new Database(file);
  db.exec(SAMPLE + extraSql);
  db.close();
  dialect = createDialect({ type: 'sqlite', file }) as SqliteDialect;
  await dialect.connect();
  app = new Database(file);
  return { d: dialect, app };
}

interface TrackRow {
  _sl_version: number;
  _sl_deleted: number;
  _sl_origin: string | null;
  _sl_changed_at: string;
  [key: string]: unknown;
}
const track = (db: Database.Database, table: string) => db.prepare(`SELECT * FROM "_sl_track_${table}" ORDER BY _sl_version`).all() as TrackRow[];
const slObjects = (db: Database.Database) =>
  (db.prepare(`SELECT type, name FROM sqlite_master WHERE name LIKE '\\_sl\\_%' ESCAPE '\\' ORDER BY name`).all() as { type: string; name: string }[]).map(
    (o) => `${o.type}:${o.name}`,
  );

describe('sqlite tracking: installing', () => {
  it('is not installed in a fresh database', async () => {
    const { d } = await setUp();
    expect(await d.trackingStatus()).toEqual({ installed: false, installationId: null, version: null, objectsVersion: null, problem: null, tables: [] });
  });

  it('creates its objects and reports the table', async () => {
    const { d, app } = await setUp();
    await d.installTracking({ schema: null, name: 'customers' });
    expect(slObjects(app)).toEqual([
      'trigger:_sl_del_customers',
      'trigger:_sl_ins_customers',
      'table:_sl_meta',
      'table:_sl_state',
      'table:_sl_tables',
      'table:_sl_track_customers',
      'index:_sl_track_customers_version',
      'trigger:_sl_upd_customers',
    ]);
    const status = await d.trackingStatus();
    expect(status).toMatchObject({ installed: true, version: 0, objectsVersion: 1, problem: null });
    expect(status.installationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(status.tables).toEqual([
      { schema: null, name: 'customers', state: 'ok', keyColumns: ['id'], sinceVersion: 0, installedAt: expect.any(String), lastChangeAt: null },
    ]);
    // Its own tables stay out of the schema; the database's settings are untouched.
    expect((await d.introspect()).tables.map((t) => t.name)).not.toContain('_sl_state');
    expect(app.pragma('journal_mode', { simple: true })).toBe('delete');
  });

  it('refuses tables it cannot track', async () => {
    const { d } = await setUp();
    await expect(d.installTracking({ schema: null, name: 'audit_log' })).rejects.toMatchObject({ code: 'no_primary_key' });
    await expect(d.installTracking({ schema: null, name: 'nope' })).rejects.toMatchObject({ code: 'table_missing' });
    await expect(d.installTracking({ schema: null, name: '_sl_state' })).rejects.toBeInstanceOf(DialectError);
  });

  it('handles odd table names and keeps their objects apart', async () => {
    const { d, app } = await setUp(`CREATE TABLE "odd ""name"" table" (code TEXT PRIMARY KEY, v INT); CREATE TABLE "odd__name__table" (code TEXT PRIMARY KEY);`);
    await d.installTracking({ schema: null, name: 'odd "name" table' });
    await d.installTracking({ schema: null, name: 'odd__name__table' });
    app.prepare(`INSERT INTO "odd ""name"" table" VALUES ('a', 1)`).run();
    app.prepare(`INSERT INTO "odd__name__table" VALUES ('b')`).run();
    expect(track(app, 'odd__name__table').map((r) => r.code)).toEqual(['a']);
    expect(track(app, 'odd__name__table_2').map((r) => r.code)).toEqual(['b']);
    expect((await d.trackingStatus()).tables.map((t) => t.state)).toEqual(['ok', 'ok']);
  });
});

describe('sqlite tracking: recording changes', () => {
  it('records the writes of other applications', async () => {
    const { d, app } = await setUp();
    await d.installTracking({ schema: null, name: 'customers' });
    app.prepare(`INSERT INTO customers (id, name, region_id) VALUES (10, 'New', 1)`).run();
    app.prepare(`UPDATE customers SET name = 'Renamed' WHERE id = 1`).run();
    app.prepare(`DELETE FROM customers WHERE id = 2`).run();
    expect(track(app, 'customers').map((r) => [r.id, r._sl_version, r._sl_deleted, r._sl_origin])).toEqual([
      [10, 1, 0, null],
      [1, 2, 0, null],
      [2, 3, 1, null],
    ]);
    expect(track(app, 'customers')[0]!._sl_changed_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    // A row changed again has one entry, with its newest version.
    app.prepare(`UPDATE customers SET name = 'Again' WHERE id = 10`).run();
    expect(track(app, 'customers').map((r) => [r.id, r._sl_version])).toEqual([
      [1, 2],
      [2, 3],
      [10, 4],
    ]);
    expect((await d.trackingStatus()).version).toBe(4);
  });

  it('records a changed key as a delete of the old one', async () => {
    const { d, app } = await setUp();
    await d.installTracking({ schema: null, name: 'products' });
    app.prepare(`INSERT INTO products (sku, name, price) VALUES ('TMP-1', 'Temp', 1)`).run();
    app.prepare(`UPDATE products SET sku = 'TMP-2' WHERE sku = 'TMP-1'`).run();
    expect(track(app, 'products').map((r) => [r.sku, r._sl_deleted])).toEqual([
      ['TMP-1', 1],
      ['TMP-2', 0],
    ]);
  });

  it('tracks composite keys', async () => {
    const { d, app } = await setUp();
    await d.installTracking({ schema: null, name: 'work_order_lines' });
    app.prepare(`INSERT INTO work_order_lines (work_order_id, line_no, sku, unit_price) VALUES ('6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11', 7, 'VLV-220', 12.5)`).run();
    app.prepare(`UPDATE work_order_lines SET line_no = 8 WHERE line_no = 7`).run();
    expect(track(app, 'work_order_lines').map((r) => [r.line_no, r._sl_deleted])).toEqual([
      [7, 1],
      [8, 0],
    ]);
  });

  it('never makes a write of another application fail, whatever its conflict clause', async () => {
    const { d, app } = await setUp();
    await d.installTracking({ schema: null, name: 'customers' });
    app.prepare(`INSERT INTO customers (id, name, region_id) VALUES (10, 'A', 1)`).run();
    app.prepare(`UPDATE customers SET name = 'B' WHERE id = 10`).run();
    // These would turn a conflict clause in the triggers into ignored or failing tracking writes.
    expect(() => app.prepare(`INSERT OR IGNORE INTO customers (id, name, region_id) VALUES (11, 'C', 1)`).run()).not.toThrow();
    expect(() => app.prepare(`INSERT OR ABORT INTO customers (id, name, region_id) VALUES (12, 'D', 1)`).run()).not.toThrow();
    expect(() => app.prepare(`UPDATE OR FAIL customers SET name = 'E' WHERE id = 10`).run()).not.toThrow();
    expect(() => app.prepare(`UPDATE OR ROLLBACK customers SET name = 'F' WHERE id = 10`).run()).not.toThrow();
    expect(() => app.prepare(`REPLACE INTO customers (id, name, region_id) VALUES (10, 'G', 2)`).run()).not.toThrow();
    const rows = track(app, 'customers');
    expect(rows.map((r) => r.id)).toEqual([11, 12, 10]);
    expect(rows.at(-1)!._sl_deleted).toBe(0);
  });

  it('tags the writes of a device with its origin, and only those', async () => {
    const { d, app } = await setUp();
    await d.installTracking({ schema: null, name: 'customers' });
    await d.withOrigin('tablet-7', (db) => db.prepare(`UPDATE customers SET name = 'By device' WHERE id = 1`).run());
    app.prepare(`UPDATE customers SET name = 'By app' WHERE id = 2`).run();
    expect(track(app, 'customers').map((r) => [r.id, r._sl_origin])).toEqual([
      [1, 'tablet-7'],
      [2, null],
    ]);
    expect(app.prepare('SELECT origin FROM _sl_state').pluck().get()).toBeNull();
  });

  it('leaves nothing behind when the work of a device fails', async () => {
    const { d, app } = await setUp();
    await d.installTracking({ schema: null, name: 'customers' });
    await expect(
      d.withOrigin('tablet-7', (db) => {
        db.prepare(`UPDATE customers SET name = 'Half' WHERE id = 1`).run();
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(app.prepare('SELECT name FROM customers WHERE id = 1').pluck().get()).toBe('Bakery Miller');
    expect(track(app, 'customers')).toEqual([]);
    expect(app.prepare('SELECT origin FROM _sl_state').pluck().get()).toBeNull();
  });
});

describe('sqlite tracking: damage and repair', () => {
  it('notices missing triggers and repairs them', async () => {
    const { d, app } = await setUp();
    await d.installTracking({ schema: null, name: 'customers' });
    app.exec('DROP TRIGGER _sl_upd_customers');
    expect((await d.trackingStatus()).tables[0]?.state).toBe('triggers_missing');
    app.prepare(`INSERT INTO customers (id, name, region_id) VALUES (10, 'A', 1)`).run();
    await d.installTracking({ schema: null, name: 'customers' });
    // Repaired: changes before are gone, and the table is tracked from now on.
    expect((await d.trackingStatus()).tables[0]).toMatchObject({ state: 'ok', sinceVersion: 1 });
    expect(track(app, 'customers')).toEqual([]);
  });

  it('notices a table rebuilt by a migration (its triggers are gone with the old table)', async () => {
    const { d, app } = await setUp();
    await d.installTracking({ schema: null, name: 'regions' });
    app.exec(`
      CREATE TABLE regions_new (id INTEGER PRIMARY KEY, name TEXT NOT NULL, code TEXT);
      INSERT INTO regions_new (id, name) SELECT id, name FROM regions;
      PRAGMA foreign_keys = OFF;
      DROP TABLE regions;
      ALTER TABLE regions_new RENAME TO regions;`);
    expect((await d.trackingStatus()).tables[0]?.state).toBe('triggers_missing');
  });

  it('notices a changed primary key and a dropped table', async () => {
    const { d, app } = await setUp('CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT); CREATE TABLE tags (id INTEGER PRIMARY KEY);');
    await d.installTracking({ schema: null, name: 'notes' });
    await d.installTracking({ schema: null, name: 'tags' });
    app.exec(`DROP TABLE notes; CREATE TABLE notes (uid TEXT PRIMARY KEY, text TEXT); DROP TABLE tags;`);
    expect((await d.trackingStatus()).tables.map((t) => [t.name, t.state])).toEqual([
      ['notes', 'key_changed'],
      ['tags', 'table_missing'],
    ]);
  });

  it('keeps applications working without the counter row, and never counts backwards', async () => {
    const { d, app } = await setUp();
    await d.installTracking({ schema: null, name: 'customers' });
    app.prepare(`UPDATE customers SET name = 'x' WHERE id = 1`).run();
    app.prepare(`UPDATE customers SET name = 'y' WHERE id = 2`).run();
    app.exec('DELETE FROM _sl_state');
    expect(() => app.prepare(`UPDATE customers SET name = 'z' WHERE id = 3`).run()).not.toThrow();
    expect((await d.trackingStatus()).problem).toMatch(/_sl_state/);
    await d.installTracking({ schema: null, name: 'regions' });
    expect((await d.trackingStatus()).version).toBe(2);
  });
});

describe('sqlite tracking: removing', () => {
  it('removes a table, then everything', async () => {
    const { d, app } = await setUp();
    await d.installTracking({ schema: null, name: 'customers' });
    await d.installTracking({ schema: null, name: 'regions' });
    await d.uninstallTracking({ schema: null, name: 'customers' });
    await d.uninstallTracking({ schema: null, name: 'customers' }); // twice is fine
    expect(slObjects(app).filter((o) => o.includes('customers'))).toEqual([]);
    expect((await d.trackingStatus()).tables.map((t) => t.name)).toEqual(['regions']);
    app.prepare(`UPDATE customers SET name = 'still works' WHERE id = 1`).run();

    await d.removeTracking();
    expect(slObjects(app)).toEqual([]);
    expect((await d.trackingStatus()).installed).toBe(false);
    app.prepare(`UPDATE regions SET name = 'still works' WHERE id = 1`).run();
  });

  it('gives a new installation id after removing everything', async () => {
    const { d } = await setUp();
    await d.installTracking({ schema: null, name: 'customers' });
    const first = (await d.trackingStatus()).installationId;
    await d.removeTracking();
    await d.installTracking({ schema: null, name: 'customers' });
    expect((await d.trackingStatus()).installationId).not.toBe(first);
  });
});
