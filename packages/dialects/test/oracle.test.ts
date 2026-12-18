import { afterEach, describe, expect, it } from 'vitest';
import { createDialect, DialectError, type Dialect, type OracleSettings } from '../src';
import { checkEnclosed, oracleDatetime, scan, shown, stored } from '../src/oracle/sql';
import { oracleDeclaration, oracleLogicalType } from '../src/oracle/types';
import { oracleRelease } from '../src/oracle/index';
import { createTestTarget, oracleServer, oracleStatements, oracleText, type TestTarget } from './targets';

const server = oracleServer();

let target: TestTarget | undefined;
let dialect: Dialect | undefined;
afterEach(async () => {
  await dialect?.close();
  dialect = undefined;
  await target?.close();
  target = undefined;
});

async function open(extraSql = '') {
  target = await createTestTarget({ type: 'oracle', extraSql });
  dialect = createDialect(target.settings);
  await dialect.connect();
  return { d: dialect, sql: target.sql, settings: target.settings as OracleSettings };
}

const customers = { schema: null, name: 'customers' };
const filter = (sql: string[], params: (string | number | boolean | null)[] = []) => ({ sql, params });

describe('oracle: names, logical types and values', () => {
  it('names releases as Oracle does', () => {
    expect(['11.2.0.4.0', '19.0.0.0.0', '21.3.0.0.0', '23.4.0.24.05', '23.26.4.0.0'].map(oracleRelease)).toEqual(['11g', '19c', '21c', '23ai', '26ai']);
  });

  it('shows names Oracle keeps in upper case in lower case, and quotes them back', () => {
    expect(shown('CUSTOMERS')).toBe('customers');
    expect(shown('Mixed Case')).toBe('Mixed Case');
    expect(shown('_sl_meta')).toBe('_sl_meta');
    expect(stored('customers')).toBe('CUSTOMERS');
    expect(stored('Mixed Case')).toBe('Mixed Case');
    expect(stored('_sl_meta')).toBe('_sl_meta');
  });

  it('maps the native types', () => {
    expect(oracleLogicalType('NUMBER(9)')).toEqual({ kind: 'int32' });
    expect(oracleLogicalType('NUMBER(1)')).toEqual({ kind: 'int32' });
    expect(oracleLogicalType('NUMBER(18)')).toEqual({ kind: 'int64' });
    expect(oracleLogicalType('NUMBER(19)')).toEqual({ kind: 'decimal', precision: 19, scale: 0 });
    expect(oracleLogicalType('NUMBER(10,2)')).toEqual({ kind: 'decimal', precision: 10, scale: 2 });
    expect(oracleLogicalType('NUMBER(5,-2)')).toEqual({ kind: 'decimal', precision: 7, scale: 0 });
    expect(oracleLogicalType('NUMBER')).toEqual({ kind: 'decimal' });
    expect(oracleLogicalType('INTEGER')).toEqual({ kind: 'decimal', precision: 38, scale: 0 });
    expect(oracleLogicalType('FLOAT')).toEqual({ kind: 'float' });
    expect(oracleLogicalType('BINARY_DOUBLE')).toEqual({ kind: 'float' });
    expect(oracleLogicalType('VARCHAR2(50 CHAR)')).toEqual({ kind: 'string', maxLength: 50 });
    expect(oracleLogicalType('CHAR(1 BYTE)')).toEqual({ kind: 'string', maxLength: 1 });
    expect(oracleLogicalType('NVARCHAR2(30)')).toEqual({ kind: 'string', maxLength: 30 });
    expect(oracleLogicalType('CLOB')).toEqual({ kind: 'text' });
    expect(oracleLogicalType('DATE')).toEqual({ kind: 'datetime' });
    expect(oracleLogicalType('TIMESTAMP(6) WITH TIME ZONE')).toEqual({ kind: 'datetime' });
    expect(oracleLogicalType('TIMESTAMP(3) WITH LOCAL TIME ZONE')).toEqual({ kind: 'datetime' });
    expect(oracleLogicalType('RAW(16)')).toEqual({ kind: 'binary' });
    expect(oracleLogicalType('BLOB')).toEqual({ kind: 'binary' });
    expect(oracleLogicalType('BOOLEAN')).toEqual({ kind: 'bool' });
    // Devices cannot hold these.
    expect(oracleLogicalType('INTERVAL DAY(2) TO SECOND(6)')).toBeNull();
    expect(oracleLogicalType('ROWID')).toBeNull();
    expect(oracleLogicalType('XMLTYPE')).toBeNull();
    expect(oracleLogicalType('JSON')).toBeNull();
  });

  it('writes types as Oracle does', () => {
    expect(oracleDeclaration({ type: 'NUMBER', length: 22, charUsed: null, precision: 10, scale: 2 })).toBe('NUMBER(10,2)');
    expect(oracleDeclaration({ type: 'NUMBER', length: 22, charUsed: null, precision: 18, scale: 0 })).toBe('NUMBER(18)');
    expect(oracleDeclaration({ type: 'NUMBER', length: 22, charUsed: null, precision: null, scale: 0 })).toBe('INTEGER');
    expect(oracleDeclaration({ type: 'NUMBER', length: 22, charUsed: null, precision: null, scale: null })).toBe('NUMBER');
    expect(oracleDeclaration({ type: 'VARCHAR2', length: 50, charUsed: 'C', precision: null, scale: null })).toBe('VARCHAR2(50 CHAR)');
    expect(oracleDeclaration({ type: 'CHAR', length: 3, charUsed: 'B', precision: null, scale: null })).toBe('CHAR(3 BYTE)');
    expect(oracleDeclaration({ type: 'RAW', length: 16, charUsed: null, precision: null, scale: null })).toBe('RAW(16)');
    expect(oracleDeclaration({ type: 'TIMESTAMP(3)', length: 11, charUsed: null, precision: null, scale: 3 })).toBe('TIMESTAMP(3)');
  });

  it('writes datetimes in one format whatever the session takes (UTC, no zone)', () => {
    expect(oracleDatetime('2026-12-15T10:00:00')).toBe('2026-12-15 10:00:00.000000000');
    expect(oracleDatetime('2026-12-15 10:00')).toBe('2026-12-15 10:00:00.000000000');
    expect(oracleDatetime('2026-12-15')).toBe('2026-12-15 00:00:00.000000000');
    expect(oracleDatetime('2026-12-15T10:00:00.123456Z')).toBe('2026-12-15 10:00:00.123456000');
    expect(oracleDatetime('2026-12-15T12:30:00.25+02:00')).toBe('2026-12-15 10:30:00.250000000');
    expect(oracleDatetime('not a date')).toBe('not a date');
  });

  it('keeps filters and queries inside their parentheses', () => {
    expect(scan("a = ')' AND \"b)\" = 1 AND q'[it's (]' = x AND nq'{)}' = y -- )\n")).toMatchObject({ lowest: 0, depth: 0, semicolon: false, variable: false, open: false });
    expect(scan("TO_CHAR(d, 'HH24:MI') = '10:00' /* ) ; :x */")).toMatchObject({ depth: 0, semicolon: false, variable: false });
    expect(scan('a = :1').variable).toBe(true);
    expect(scan('a = :b').variable).toBe(true);
    expect(() => checkEnclosed('1=1) UNION SELECT 1 FROM dual WHERE (1=1', 'filter_invalid', 'filter')).toThrow(/parentheses/);
    expect(() => checkEnclosed("name = 'x", 'filter_invalid', 'filter')).toThrow(/unterminated/);
    expect(() => checkEnclosed("name = q'[x'", 'filter_invalid', 'filter')).toThrow(/unterminated/);
    expect(() => checkEnclosed('a = 1; DROP TABLE x', 'query_invalid', 'query')).toThrow(/;/);
  });

  it("translates the tests' SQL", () => {
    expect(oracleText(`SELECT "id", "_sl_origin" FROM "_sl_track_x" WHERE name = ? AND note = '?"x"'`)).toBe(`SELECT "ID", "_sl_origin" FROM "_sl_track_x" WHERE name = :1 AND note = '?"x"'`);
    expect(oracleStatements("-- header\nCREATE TABLE a (x int);\nINSERT INTO a VALUES (';');\nBEGIN\n  NULL;\nEND;\n/\nCOMMIT;")).toEqual([
      'CREATE TABLE a (x int)',
      "INSERT INTO a VALUES (';')",
      'BEGIN\n  NULL;\nEND;',
      'COMMIT',
    ]);
  });
});

describe.skipIf(!server)('oracle: connecting', () => {
  it('reports the version', async () => {
    const { d } = await open();
    expect((await d.ping()).version).toMatch(/^Oracle Database \d+(c|ai) \(\d+\./);
  });

  it('explains a wrong password, an unknown service, an unreachable server and a missing meta schema', async () => {
    const { settings } = await open();
    const fails = async (s: Partial<OracleSettings>) => {
      const d = createDialect({ ...settings, ...s });
      const err = await d.connect().catch((e: unknown) => e);
      await d.close();
      expect(err).toBeInstanceOf(DialectError);
      return err as DialectError;
    };
    expect(await fails({ password: 'wrong' })).toMatchObject({ code: 'db_access', message: expect.stringContaining(settings.user) });
    expect(await fails({ database: 'SL_NO_SUCH_SERVICE' })).toMatchObject({ code: 'db_not_found', message: expect.stringContaining('DB_NAME') });
    expect(await fails({ host: '127.0.0.1', port: 1 })).toMatchObject({ code: 'db_unavailable', message: expect.stringContaining('127.0.0.1:1') });
    expect(await fails({ metaSchema: 'sl_no_such_schema' })).toMatchObject({ code: 'db_invalid', message: expect.stringContaining('DB_META_SCHEMA') });
  });

  it('takes the connection from DB_URL (an oracle:// URL or a connect string), and never shows the password', async () => {
    const { settings } = await open();
    const url = `oracle://${settings.user}:${encodeURIComponent(settings.password)}@${settings.host}:${settings.port}/${settings.database}`;
    dialect = createDialect({ ...settings, url, host: 'ignored', user: '', password: '' });
    await dialect.connect();
    expect(dialect.target).toBe(`${settings.host}:${settings.port}/${settings.database}`);
    expect((await dialect.ping()).version).toMatch(/^Oracle Database/);
    await dialect.close();
    const descriptor = `(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${settings.host})(PORT=${settings.port}))(CONNECT_DATA=(SERVICE_NAME=${settings.database})))`;
    dialect = createDialect({ ...settings, url: descriptor, host: 'ignored' });
    await dialect.connect();
    expect(dialect.target).toBe(`${settings.host}:${settings.port}/${settings.database}`);
    expect(dialect.target).not.toContain(settings.password);
  });
});

describe.skipIf(!server)('oracle: introspection', () => {
  it("lists the user's tables (no schema) without sync-link's own, views, temporary tables or Oracle's", async () => {
    const { d } = await open(`
      CREATE TABLE "_sl_old" (id NUMBER(9) PRIMARY KEY);
      CREATE TABLE "Mixed Case" ("Id" NUMBER(9) PRIMARY KEY, plain VARCHAR2(10));
      CREATE GLOBAL TEMPORARY TABLE scratch (id NUMBER(9)) ON COMMIT DELETE ROWS;
      CREATE VIEW open_orders AS SELECT * FROM work_orders;`);
    const { tables } = await d.introspect();
    expect(tables.map((t) => `${t.schema}.${t.name}`)).toEqual([
      'null.Mixed Case',
      'null.audit_log',
      'null.customers',
      'null.products',
      'null.regions',
      'null.technicians',
      'null.work_order_lines',
      'null.work_orders',
    ]);
    expect(tables[0]).toMatchObject({ primaryKey: ['Id'], columns: [{ name: 'Id' }, { name: 'plain' }] });
  });

  it('describes columns, keys and types', async () => {
    const { d } = await open(`
      CREATE TABLE odd (id NUMBER(9) GENERATED ALWAYS AS IDENTITY PRIMARY KEY, span INTERVAL DAY TO SECOND, code VARCHAR2(40 BYTE),
        amount NUMBER, at TIMESTAMP(3) WITH TIME ZONE, note VARCHAR2(10 CHAR) DEFAULT 'x' NOT NULL, flag CHAR(1) DEFAULT 'N',
        doc CLOB, guid RAW(16) DEFAULT SYS_GUID(), CONSTRAINT odd_pair UNIQUE (note, flag));
      CREATE UNIQUE INDEX odd_code ON odd (code);
      CREATE UNIQUE INDEX odd_upper ON odd (UPPER(note));`);
    const { tables } = await d.introspect();
    const table = (name: string) => tables.find((t) => t.name === name)!;

    const c = table('customers');
    expect(c.primaryKey).toEqual(['id']);
    expect(c.columns.map((x) => [x.name, x.nativeType, x.type?.kind, x.nullable, x.autoIncrement])).toEqual([
      ['id', 'NUMBER(18)', 'int64', false, true],
      ['name', 'VARCHAR2(100 CHAR)', 'string', false, false],
      ['region_id', 'NUMBER(9)', 'int32', false, false],
      ['email', 'CLOB', 'text', true, false],
      ['phone', 'VARCHAR2(30 CHAR)', 'string', true, false],
      ['created_at', 'TIMESTAMP(0)', 'datetime', false, false],
    ]);
    expect(c.columns.find((x) => x.name === 'created_at')?.default).toMatch(/^LOCALTIMESTAMP\(0\)$/i);
    expect(c.columns.find((x) => x.name === 'id')?.default).toBeNull();
    expect(c.columns.find((x) => x.name === 'email')?.default).toBeNull();
    expect(c.foreignKeys).toEqual([{ columns: ['region_id'], refSchema: null, refTable: 'regions', refColumns: ['id'] }]);
    expect(table('products').columns.find((x) => x.name === 'price')?.type).toEqual({ kind: 'decimal', precision: 10, scale: 2 });
    expect(table('work_orders').columns.find((x) => x.name === 'scheduled_on')).toMatchObject({ nativeType: 'DATE', type: { kind: 'datetime' } });
    const lines = table('work_order_lines');
    expect(lines.primaryKey).toEqual(['work_order_id', 'line_no']);
    expect(lines.columns.find((x) => x.name === 'line_total')).toMatchObject({ generated: true, default: null });
    expect(lines.columns.find((x) => x.name === 'quantity')).toMatchObject({ generated: false, type: { kind: 'float' }, nativeType: 'BINARY_FLOAT' });
    expect(lines.foreignKeys).toContainEqual({ columns: ['sku'], refSchema: null, refTable: 'products', refColumns: ['sku'] });
    expect(table('technicians').uniqueKeys).toEqual([['login']]);
    expect(table('technicians').columns.find((x) => x.name === 'active')).toMatchObject({ type: { kind: 'int32' }, default: '1' });
    expect(table('audit_log').primaryKey).toEqual([]);

    const odd = table('odd');
    expect(odd.columns.map((x) => [x.name, x.type, x.autoIncrement, x.generated])).toEqual([
      ['id', { kind: 'int32' }, true, false],
      ['span', null, false, false],
      ['code', { kind: 'string', maxLength: 40 }, false, false],
      ['amount', { kind: 'decimal' }, false, false],
      ['at', { kind: 'datetime' }, false, false],
      ['note', { kind: 'string', maxLength: 10 }, false, false],
      ['flag', { kind: 'string', maxLength: 1 }, false, false],
      ['doc', { kind: 'text' }, false, false],
      ['guid', { kind: 'binary' }, false, false],
    ]);
    expect(odd.columns.find((x) => x.name === 'note')?.default).toBe("'x'");
    expect(odd.columns.find((x) => x.name === 'guid')?.default).toMatch(/^SYS_GUID\(\)$/i);
    // A unique index of an expression is not a unique key of the column.
    expect(odd.uniqueKeys).toEqual([['note', 'flag'], ['code']]);
  });
});

describe.skipIf(!server)('oracle: filters', () => {
  it('accepts a working filter', async () => {
    const { d } = await open();
    expect(await d.checkFilter(customers, filter(['region_id = ', ' AND email IS NOT NULL'], [null]))).toBeNull();
    expect(await d.checkFilter(customers, filter(['region_id = 1 -- only the north'], []))).toBeNull();
    expect(await d.checkFilter(customers, filter(["name <> '?' AND id IN (SELECT customer_id FROM work_orders WHERE status = ", ')'], ['open']))).toBeNull();
  });

  it('reports what is wrong with a filter', async () => {
    const { d } = await open();
    expect(await d.checkFilter(customers, filter(['regoin_id = ', ''], [1]))).toMatch(/REGOIN_ID/);
    expect(await d.checkFilter(customers, filter(['region_id = = 1']))).toMatch(/ORA-/);
    expect(await d.checkFilter(customers, filter(['region_id = :x']))).toMatch(/:variable/);
    expect(await d.checkFilter(customers, filter(['1) UNION SELECT 1 FROM dual WHERE (1']))).toMatch(/parentheses/);
  });

  it('never lets a filter write', async () => {
    const { d, sql } = await open();
    for (const f of ['1=1) DELETE FROM customers WHERE (1=1', '1=1; DELETE FROM customers', '1=1 /* ) DELETE FROM customers --', '1=1)) DELETE FROM customers --']) {
      expect(await d.checkFilter(customers, filter([f])), f).not.toBeNull();
      await expect(d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: filter([f]), limit: 10 }), f).rejects.toMatchObject({ code: 'filter_invalid' });
    }
    expect(await sql.column('SELECT count(*) FROM customers')).toEqual([3]);
  });

  it('leaves out rows marked as deleted, not those without a value', async () => {
    const { d } = await open();
    const left = async (sql: string[], params: number[], without: { column: string; value: string | number | boolean }) => {
      const f = { sql, params, without };
      expect(await d.checkFilter(customers, f)).toBeNull();
      const preview = await d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: f, limit: 10 });
      const rows = await d.snapshotRows({ table: customers, columns: ['id'], key: ['id'], after: null, filter: f, limit: 10 });
      expect(rows).toHaveLength(preview.matching);
      return preview.matching;
    };
    const all = await left(['1 = 1'], [], { column: 'id', value: 999 });
    expect(await left(['1 = 1'], [], { column: 'id', value: 1 })).toBe(all - 1);
    expect(await left(['region_id = ', ' -- north'], [1], { column: 'id', value: 1 })).toBe(1);
    expect(await left(['1 = 1'], [], { column: 'email', value: 'nobody@example.com' })).toBe(all); // also rows without an address
    expect(await left(['1 = 1'], [], { column: 'name', value: 'Hotel Sonnenhof' })).toBe(all - 1);
    // An exact match, even though strings are compared with LIKE (CLOBs: no <>).
    expect(await left(['1 = 1'], [], { column: 'name', value: 'Hotel%' })).toBe(all);
    expect(await left(['1 = 1'], [], { column: 'name', value: 'Hotel_Sonnenhof' })).toBe(all);
    expect(await d.checkFilter(customers, { sql: ['1 = 1'], params: [], without: { column: 'nope', value: 1 } })).not.toBeNull();
    // Yes/no columns.
    const technicians = (without?: { column: string; value: boolean }) =>
      d.previewRows({ table: { schema: null, name: 'technicians' }, columns: ['id'], orderBy: ['id'], filter: { sql: ['1 = 1'], params: [], without }, limit: 10 });
    const [active, inactive] = [await technicians({ column: 'active', value: false }), await technicians({ column: 'active', value: true })];
    expect(active.matching).toBeGreaterThan(0);
    expect(active.matching + inactive.matching).toBe(active.total);
  });

  it('previews the matching rows with bound values', async () => {
    const { d } = await open();
    const result = await d.previewRows({ table: customers, columns: ['id', 'name'], orderBy: ['id'], filter: filter(['region_id = ', ''], [1]), limit: 1 });
    expect(result).toEqual({ rows: [[1n, 'Bakery Miller']], matching: 2, total: 3 });
    const injected = await d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: filter(['name = ', ''], ["x' OR '1'='1"]), limit: 10 });
    expect(injected).toEqual({ rows: [], matching: 0, total: 3 });
    expect((await d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: filter(['region_id = ', ''], [null]), limit: 10 })).matching).toBe(0);
    // A boolean variable is 1 or 0 (Oracle before 23ai has no booleans in SQL).
    expect((await d.previewRows({ table: { schema: null, name: 'technicians' }, columns: ['login'], orderBy: ['id'], filter: filter(['active = ', ''], [true]), limit: 10 })).rows).toEqual([
      ['anna'],
      ['ben'],
    ]);
  });
});

describe.skipIf(!server)('oracle: admin queries (external user source)', () => {
  it('returns columns (in lower case) and rows, at most the limit', async () => {
    const { d } = await open();
    const all = await d.runQuery('SELECT login AS username, password_hash, region_id, active FROM technicians ORDER BY id;', 10);
    expect(all.columns).toEqual(['username', 'password_hash', 'region_id', 'active']);
    expect(all.rows.map((r) => [r[0], r[3]])).toEqual([
      ['anna', 1],
      ['ben', 1],
    ]);
    expect(all.truncated).toBe(false);
    expect(await d.runQuery("SELECT login FROM technicians WHERE login = 'anna' -- first", 1)).toEqual({ columns: ['login'], rows: [['anna']], truncated: false });
    expect((await d.runQuery('SELECT login FROM technicians', 1)).truncated).toBe(true);
    expect((await d.runQuery('WITH t AS (SELECT login FROM technicians) SELECT * FROM t', 10)).rows).toHaveLength(2);
  });

  it('refuses anything that is not one read-only query', async () => {
    const { d, sql } = await open();
    for (const q of [
      'DELETE FROM technicians',
      'SELECT 1 AS x FROM dual; DELETE FROM technicians',
      'SELECT 1 AS x FROM dual) UNION ALL SELECT * FROM (SELECT 1 AS x FROM dual',
      'UPDATE technicians SET active = 0',
      'CREATE TABLE x (a int)',
      'BEGIN NULL; END;',
      'SELECT nope FROM technicians',
      'SELECT login FROM technicians WHERE id = :1',
      'SELECT login, login FROM technicians',
      'SELECT login FROM technicians FOR UPDATE',
      'not sql at all',
    ]) {
      await expect(d.runQuery(q, 10), q).rejects.toMatchObject({ code: 'query_invalid' });
    }
    expect(await sql.column('SELECT count(*) FROM technicians')).toEqual([2]);
  });
});

describe.skipIf(!server)('oracle: reading for devices', () => {
  it('pages snapshots in key order, also by composite keys, with the values devices need', async () => {
    const { d } = await open(
      'CREATE TABLE stamps (id NUMBER(9) PRIMARY KEY, at TIMESTAMP(3) WITH TIME ZONE, local TIMESTAMP(3), day DATE, big NUMBER(18), huge NUMBER(30), price NUMBER(10,4), any_number NUMBER, ratio BINARY_DOUBLE, doc CLOB, bytes RAW(4), at_local TIMESTAMP WITH LOCAL TIME ZONE);' +
        "INSERT INTO stamps VALUES (1, TIMESTAMP '2026-12-15 12:00:00.250 +02:00', TIMESTAMP '2026-12-15 10:00:00.5', TIMESTAMP '2026-12-15 10:00:00', 9007199254740993, 123456789012345678901234567890, 12.5, 0.5, 0.25, 'long text', HEXTORAW('00FF'), TIMESTAMP '2026-12-15 12:00:00 +02:00');" +
        'INSERT INTO stamps (id) VALUES (2);',
    );
    const lines = { table: { schema: null, name: 'work_order_lines' }, columns: ['work_order_id', 'line_no', 'sku'], key: ['work_order_id', 'line_no'], filter: null, limit: 2 };
    const first = await d.snapshotRows({ ...lines, after: null });
    expect(first).toEqual([
      ['6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11', 1, 'FLT-100'],
      ['6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11', 2, 'SRV-HR'],
    ]);
    const second = await d.snapshotRows({ ...lines, after: [first[1]![0] as string, first[1]![1] as number] });
    expect(second.map((r) => r[2])).toEqual(['VLV-220']);
    expect(await d.snapshotRows({ table: customers, columns: ['id', 'name'], key: ['id'], after: [1n], filter: filter(['region_id = ', ''], [1]), limit: 10 })).toEqual([
      [2n, 'Garage Schmidt'],
    ]);
    // Values as the server's toWire wants them: text dates, exact decimals as text, bytes.
    const [order] = await d.snapshotRows({ table: { schema: null, name: 'work_orders' }, columns: ['scheduled_on', 'updated_at', 'notes'], key: ['id'], after: null, filter: null, limit: 1 });
    expect(order).toEqual(['2026-12-16T00:00:00', expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/), 'Oven ventilation']);
    const [product] = await d.snapshotRows({ table: { schema: null, name: 'products' }, columns: ['price', 'picture'], key: ['sku'], after: null, filter: null, limit: 1 });
    expect(product).toEqual(['24.90', null]);
    const columns = ['at', 'local', 'day', 'big', 'huge', 'price', 'any_number', 'ratio', 'doc', 'bytes', 'at_local'];
    const stamps = await d.snapshotRows({ table: { schema: null, name: 'stamps' }, columns, key: ['id'], after: null, filter: null, limit: 2 });
    expect(stamps).toEqual([
      [
        '2026-12-15T10:00:00.250Z',
        '2026-12-15T10:00:00.500',
        '2026-12-15T10:00:00',
        9007199254740993n,
        '123456789012345678901234567890',
        '12.5000',
        '0.5',
        0.25,
        'long text',
        Buffer.from([0, 255]),
        '2026-12-15T10:00:00.000000Z',
      ],
      [null, null, null, null, null, null, null, null, null, null, null],
    ]);
  });

  it('pages text keys in binary order, whatever the session sorts by', async () => {
    const { d } = await open("CREATE TABLE codes (code VARCHAR2(20) PRIMARY KEY); INSERT INTO codes VALUES ('a-c'), ('ab'), ('a c'), ('ac'), ('b'), ('A-B'), ('a_b'), ('Ä');");
    const all = (await d.snapshotRows({ table: { schema: null, name: 'codes' }, columns: ['code'], key: ['code'], after: null, filter: null, limit: 100 })).map((r) => r[0]);
    const paged: unknown[] = [];
    let after: string | null = null;
    for (;;) {
      const page = await d.snapshotRows({ table: { schema: null, name: 'codes' }, columns: ['code'], key: ['code'], after: after === null ? null : [after], filter: null, limit: 2 });
      if (page.length === 0) break;
      paged.push(...page.map((r) => r[0]));
      after = page.at(-1)![0] as string;
    }
    expect(paged).toEqual(all);
    expect(paged).toHaveLength(8);
  });

  it('pages CHAR keys (blank-padded) and DATE keys', async () => {
    const { d } = await open(
      "CREATE TABLE padded (code CHAR(5) PRIMARY KEY); INSERT INTO padded VALUES ('a'), ('b'), ('c');" +
        "CREATE TABLE days (day DATE PRIMARY KEY); INSERT INTO days VALUES (DATE '2026-12-01'), (DATE '2026-12-02'), (TIMESTAMP '2026-12-02 10:00:00');",
    );
    const page = async (name: string, key: string, after: unknown) =>
      (await d.snapshotRows({ table: { schema: null, name }, columns: [key], key: [key], after: after === null ? null : [after as string], filter: null, limit: 1 }))[0]?.[0] ?? null;
    expect(await page('padded', 'code', null)).toBe('a    ');
    expect(await page('padded', 'code', 'a    ')).toBe('b    ');
    expect(await page('padded', 'code', 'b')).toBe('c    ');
    expect(await page('days', 'day', null)).toBe('2026-12-01T00:00:00');
    expect(await page('days', 'day', '2026-12-01T00:00:00')).toBe('2026-12-02T00:00:00');
    expect(await page('days', 'day', '2026-12-02T00:00:00')).toBe('2026-12-02T10:00:00');
  });
});
