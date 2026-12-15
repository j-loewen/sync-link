import { describe, expect, it } from 'vitest';
import type { DbColumn, DbSchema, DbTable, ProfileTable } from '@sync-link/protocol';
import { validateProfile } from '../src';

const col = (name: string, extra: Partial<DbColumn> = {}): DbColumn => ({
  name,
  nativeType: 'TEXT',
  type: { kind: 'text' },
  nullable: true,
  default: null,
  autoIncrement: false,
  generated: false,
  ...extra,
});
const dbTable = (name: string, columns: DbColumn[], primaryKey: string[], extra: Partial<DbTable> = {}): DbTable => ({
  schema: null,
  name,
  columns,
  primaryKey,
  foreignKeys: [],
  uniqueKeys: [],
  ...extra,
});

const DB: DbSchema = {
  tables: [
    dbTable('regions', [col('id', { type: { kind: 'int64' }, nullable: false, autoIncrement: true }), col('name', { nullable: false })], ['id']),
    dbTable(
      'orders',
      [
        col('id', { type: { kind: 'guid' }, nullable: false }),
        col('region_id', { type: { kind: 'int64' } }),
        col('status', { nullable: false, default: "'open'" }),
        col('created_by', { nullable: false }),
        col('total', { generated: true }),
        col('blob', { type: null, nativeType: '' }),
      ],
      ['id'],
      { foreignKeys: [{ columns: ['region_id'], refSchema: null, refTable: 'regions', refColumns: ['id'] }] },
    ),
    dbTable('log', [col('message')], []),
  ],
};

/** A valid two-way orders table; tests change one thing each. */
const orders = (patch: Partial<ProfileTable> = {}): ProfileTable => ({
  schema: null,
  name: 'orders',
  clientName: 'orders',
  direction: 'twoWay',
  conflictPolicy: 'serverWins',
  filter: 'region_id = {{user.region_id}}',
  columns: [
    { name: 'id', clientName: 'id', mode: 'inherit', conflictPolicy: null },
    { name: 'region_id', clientName: 'region_id', mode: 'inherit', conflictPolicy: null },
    { name: 'status', clientName: 'status', mode: 'inherit', conflictPolicy: null },
  ],
  insertDefaults: { created_by: '{{user.id}}' },
  ...patch,
});
const regions: ProfileTable = {
  schema: null,
  name: 'regions',
  clientName: 'regions',
  direction: 'serverToClient',
  conflictPolicy: 'serverWins',
  filter: '',
  columns: [
    { name: 'id', clientName: 'id', mode: 'inherit', conflictPolicy: null },
    { name: 'name', clientName: 'name', mode: 'inherit', conflictPolicy: null },
  ],
  insertDefaults: {},
};

const check = (tables: ProfileTable[], database: DbSchema | null = DB) => validateProfile({ tables, database, userVariables: ['region_id'] });
const codes = (tables: ProfileTable[], database: DbSchema | null = DB) => check(tables, database).map((i) => `${i.severity}:${i.code}${i.column ? `@${i.column}` : ''}`);

describe('validateProfile', () => {
  it('accepts a valid profile', () => {
    expect(codes([orders(), regions])).toEqual([]);
  });

  it('warns about an empty profile', () => {
    expect(codes([])).toEqual(['warning:empty_profile']);
  });

  it('needs the primary key, and refuses tables without one', () => {
    expect(codes([orders({ columns: orders().columns.slice(1) }), regions])).toContain('error:primary_key_not_selected@id');
    const log: ProfileTable = { ...regions, name: 'log', clientName: 'log', columns: [{ name: 'message', clientName: 'message', mode: 'inherit', conflictPolicy: null }] };
    expect(codes([log])).toEqual(['error:no_primary_key']);
  });

  it('finds tables and columns that do not exist', () => {
    expect(codes([{ ...regions, name: 'gone', clientName: 'gone' }])).toEqual(['error:table_missing']);
    const withGhost = orders({ columns: [...orders().columns, { name: 'ghost', clientName: 'ghost', mode: 'inherit', conflictPolicy: null }] });
    expect(codes([withGhost, regions])).toEqual(['error:column_missing@ghost']);
  });

  it('refuses unsupported types and writable generated columns', () => {
    const extra = (name: string, mode: 'inherit' | 'readOnly') => orders({ columns: [...orders().columns, { name, clientName: name, mode, conflictPolicy: null }] });
    expect(codes([extra('blob', 'readOnly'), regions])).toEqual(['error:unsupported_type@blob']);
    expect(codes([extra('total', 'inherit'), regions])).toEqual(['error:generated_writable@total']);
    expect(codes([extra('total', 'readOnly'), regions])).toEqual([]);
  });

  it('does not let a column widen its table direction', () => {
    const t = { ...regions, columns: [regions.columns[0]!, { name: 'name', clientName: 'name', mode: 'twoWay' as const, conflictPolicy: null }] };
    expect(codes([t])).toEqual(['error:column_mode_conflict@name']);
  });

  it('checks client names', () => {
    expect(codes([orders({ clientName: 'my orders' }), regions])).toEqual(['error:invalid_client_name']);
    expect(codes([orders({ clientName: 'Regions' }), regions])).toEqual(['error:duplicate_client_table']);
    const dupCols = orders({ columns: orders().columns.map((c) => (c.name === 'status' ? { ...c, clientName: 'ID' } : c)) });
    expect(codes([dupCols, regions])).toEqual(['error:duplicate_client_column@status']);
  });

  it('finds unknown variables in filters and defaults', () => {
    expect(codes([orders({ filter: 'team = {{user.team}}' }), regions])).toEqual(['error:unknown_variable']);
    expect(codes([orders({ insertDefaults: { created_by: '{{user.nope}}' } }), regions])).toEqual(['error:unknown_variable@created_by']);
  });

  it('needs a value for required columns a device cannot set when it inserts', () => {
    expect(codes([orders({ insertDefaults: {} }), regions])).toEqual(['error:required_column_unset@created_by']);
    // A read-only required column cannot be set by the device either.
    const ro = orders({ columns: orders().columns.map((c) => (c.name === 'status' ? { ...c, mode: 'readOnly' as const } : c)) });
    expect(codes([ro, regions])).toEqual([]); // status has a database default
    // Server → client tables never insert from devices.
    expect(codes([orders({ direction: 'serverToClient', insertDefaults: {} }), regions])).toEqual([]);
  });

  it('warns about server-assigned keys of tables devices insert into', () => {
    expect(codes([orders(), { ...regions, direction: 'twoWay' }])).toEqual(['warning:server_assigned_key']);
  });

  it('warns about references to tables outside the profile', () => {
    expect(codes([orders()])).toEqual(['warning:reference_not_synced@region_id']);
  });

  it('skips database checks when the database cannot be read', () => {
    expect(codes([{ ...regions, name: 'gone', clientName: 'gone' }], null)).toEqual([]);
  });

  it('finds tables that are in the profile twice', () => {
    expect(codes([regions, { ...regions, clientName: 'regions2' }])).toContain('error:duplicate_table');
  });

  it('refuses variables in quotes', () => {
    expect(codes([orders({ filter: "status = '{{user.username}}'" }), regions])).toEqual(['error:variable_in_quotes']);
    expect(codes([orders({ filter: "status = '{{user.nope}}'" }), regions])).toEqual(['error:unknown_variable', 'error:variable_in_quotes']);
  });

  it('reserves _sl_ names on the device for the client libraries', () => {
    expect(codes([orders({ clientName: '_SL_orders' }), regions])).toEqual(['error:reserved_client_name']);
    const cols = orders().columns.map((c) => (c.name === 'status' ? { ...c, clientName: '_sl_status' } : c));
    expect(codes([orders({ columns: cols }), regions])).toEqual(['error:reserved_client_name@status']);
  });
});
