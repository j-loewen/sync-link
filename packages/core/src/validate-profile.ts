import { DEVICE_META_PREFIX, type DbColumn, type DbSchema, type DbTable, type ProfileIssue, type ProfileTable, type SoftDeleteSetting } from '@sync-link/protocol';
import { acceptsFromClient, allowedModes, effectiveDirection } from './modes';
import { resolveSoftDelete } from './soft-delete';
import { availableVariables, findVariables, parseFilter } from './template';

/** Names on the device must work in every local database: plain identifiers. */
const CLIENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The client libraries' own tables and columns start with _sl_. */
const reserved = (name: string) => name.toLowerCase().startsWith(DEVICE_META_PREFIX);

export interface ValidateInput {
  tables: ProfileTable[];
  /** The target database's structure; null when it could not be read (database checks are skipped). */
  database: DbSchema | null;
  /** Names of the defined user variables. */
  userVariables: readonly string[];
  /** The database's setting for deleted rows. */
  softDelete?: SoftDeleteSetting | null;
}

/**
 * Checks a profile. Errors make it unusable (publishing is refused); warnings point at things
 * that work, but maybe not as intended. Pure: the same input always gives the same issues.
 */
export function validateProfile({ tables, database, userVariables, softDelete = null }: ValidateInput): ProfileIssue[] {
  const issues: ProfileIssue[] = [];
  const add = (severity: ProfileIssue['severity'], code: string, message: string, at: { table?: string; column?: string; params?: Record<string, string> } = {}) =>
    issues.push({ severity, code, message, ...at });
  const variables = new Set(availableVariables(userVariables));

  if (tables.length === 0) add('warning', 'empty_profile', 'The profile has no tables yet');

  const seenTables = new Set<string>();
  const seenClientTables = new Set<string>();
  const profileTables = new Set(tables.map((t) => key(t.schema, t.name)));

  for (const t of tables) {
    const at = { table: t.name };
    const tableKey = key(t.schema, t.name);
    if (seenTables.has(tableKey)) add('error', 'duplicate_table', `Table ${t.name} is in the profile twice`, at);
    seenTables.add(tableKey);

    if (!CLIENT_NAME.test(t.clientName)) {
      add('error', 'invalid_client_name', `"${t.clientName}" is not a valid table name on the device (letters, digits, underscore)`, { ...at, params: { name: t.clientName } });
    } else if (reserved(t.clientName)) {
      add('error', 'reserved_client_name', `Names on the device must not start with ${DEVICE_META_PREFIX}`, { ...at, params: { name: t.clientName } });
    } else if (seenClientTables.has(t.clientName.toLowerCase())) {
      add('error', 'duplicate_client_table', `Two tables are called ${t.clientName} on the device`, { ...at, params: { name: t.clientName } });
    }
    seenClientTables.add(t.clientName.toLowerCase());

    // Columns: names and modes (no database needed).
    const seenClientColumns = new Set<string>();
    const selected = new Set<string>();
    const modes = allowedModes(t.direction);
    for (const c of t.columns) {
      const cat = { table: t.name, column: c.name };
      if (selected.has(c.name)) add('error', 'duplicate_column', `Column ${c.name} is selected twice`, cat);
      selected.add(c.name);
      if (!CLIENT_NAME.test(c.clientName)) {
        add('error', 'invalid_client_name', `"${c.clientName}" is not a valid column name on the device (letters, digits, underscore)`, { ...cat, params: { name: c.clientName } });
      } else if (reserved(c.clientName)) {
        add('error', 'reserved_client_name', `Names on the device must not start with ${DEVICE_META_PREFIX}`, { ...cat, params: { name: c.clientName } });
      } else if (seenClientColumns.has(c.clientName.toLowerCase())) {
        add('error', 'duplicate_client_column', `Two columns are called ${c.clientName} on the device`, { ...cat, params: { name: c.clientName } });
      }
      seenClientColumns.add(c.clientName.toLowerCase());
      if (!modes.includes(c.mode)) {
        add('error', 'column_mode_conflict', `Column ${c.name} cannot be "${c.mode}" in a ${t.direction} table: a column may narrow its table's direction, not widen it`, {
          ...cat,
          params: { mode: c.mode, direction: t.direction },
        });
      }
    }

    // Variables in the filter and in insert defaults.
    const filter = parseFilter(t.filter);
    for (const name of new Set([...filter.variables, ...filter.quoted])) {
      if (!variables.has(name)) add('error', 'unknown_variable', `The filter uses {{${name}}}, which does not exist`, { ...at, params: { name } });
    }
    for (const name of new Set(filter.quoted)) {
      add('error', 'variable_in_quotes', `{{${name}}} is inside quotes in the filter: write it without quotes, its value is passed as a parameter`, { ...at, params: { name } });
    }
    for (const [column, value] of Object.entries(t.insertDefaults)) {
      for (const v of findVariables(value)) {
        if (!variables.has(v.name)) add('error', 'unknown_variable', `The default of ${column} uses {{${v.name}}}, which does not exist`, { ...at, column, params: { name: v.name } });
      }
    }

    if (!database) continue;
    const dbTable = database.tables.find((d) => key(d.schema, d.name) === tableKey);
    if (!dbTable) {
      add('error', 'table_missing', `Table ${t.name} does not exist in the database (any more)`, at);
      continue;
    }
    checkAgainstDatabase(t, dbTable, profileTables, add);
    const { problem } = resolveSoftDelete(t, dbTable, softDelete);
    if (problem) {
      const { code, column, value } = problem;
      const message =
        code === 'soft_delete_column'
          ? `Rows of ${t.name} cannot be marked as deleted in ${column || 'a column that is not chosen'}: it must be an ordinary column of the table with a boolean, number or text`
          : `"${value}" is not a value of ${column}: rows of ${t.name} cannot be marked as deleted with it`;
      add('error', code, message, { ...at, params: { column, value } });
    }
  }
  return issues;
}

type Add = (severity: ProfileIssue['severity'], code: string, message: string, at?: { table?: string; column?: string; params?: Record<string, string> }) => void;

function checkAgainstDatabase(t: ProfileTable, dbTable: DbTable, profileTables: Set<string>, add: Add) {
  const at = { table: t.name };
  const dbColumns = new Map(dbTable.columns.map((c) => [c.name, c]));
  const selected = new Map(t.columns.map((c) => [c.name, c]));

  if (dbTable.primaryKey.length === 0) {
    add('error', 'no_primary_key', `Table ${t.name} has no primary key, so its rows cannot be identified`, at);
  }
  for (const pk of dbTable.primaryKey) {
    if (!selected.has(pk)) add('error', 'primary_key_not_selected', `Primary key column ${pk} must be synchronized`, { ...at, column: pk });
  }

  for (const c of t.columns) {
    const db = dbColumns.get(c.name);
    const cat = { table: t.name, column: c.name };
    if (!db) {
      add('error', 'column_missing', `Column ${c.name} does not exist in the database (any more)`, cat);
      continue;
    }
    if (db.type === null) {
      add('error', 'unsupported_type', `Column ${c.name} has a type that cannot be synchronized (${db.nativeType || 'none'})`, { ...cat, params: { type: db.nativeType } });
    }
    const writes = acceptsFromClient(effectiveDirection(t, c));
    if (writes && db.generated) {
      add('error', 'generated_writable', `Column ${c.name} is computed by the database; make it read-only`, cat);
    }
  }

  // A device that inserts rows must be able to fill every required column.
  if (acceptsFromClient(t.direction)) {
    for (const db of dbTable.columns) {
      if (!isRequiredColumn(db)) continue;
      const col = selected.get(db.name);
      const deviceSets = col !== undefined && acceptsFromClient(effectiveDirection(t, col));
      if (!deviceSets && !(db.name in t.insertDefaults)) {
        add('error', 'required_column_unset', `Devices that insert rows cannot set ${db.name}, which is required (NOT NULL, no default): synchronize it writable or give it an insert default`, {
          ...at,
          column: db.name,
        });
      }
    }
  }
  for (const column of Object.keys(t.insertDefaults)) {
    const db = dbColumns.get(column);
    const col = selected.get(column);
    if (!db) add('error', 'column_missing', `Insert default for ${column}: the column does not exist`, { ...at, column });
    else if (col && acceptsFromClient(effectiveDirection(t, col))) {
      add('warning', 'default_not_used', `${column} is set by the device; its insert default is only used when the device leaves it empty`, { ...at, column });
    }
  }

  for (const fk of dbTable.foreignKeys) {
    if (fk.columns.every((c) => selected.has(c)) && !profileTables.has(key(fk.refSchema, fk.refTable))) {
      add('warning', 'reference_not_synced', `${fk.columns.join(', ')} refers to ${fk.refTable}, which is not in the profile: devices cannot resolve the reference`, {
        ...at,
        column: fk.columns[0],
        params: { target: fk.refTable },
      });
    }
  }
}

/** The column whose value the database assigns as the table's key (auto-increment, identity, ...), if it does. */
export function serverAssignedKeyColumn(table: DbTable): DbColumn | undefined {
  if (table.primaryKey.length !== 1) return undefined;
  return table.columns.find((c) => c.name === table.primaryKey[0] && c.autoIncrement);
}

/** NOT NULL, no default, not filled by the database. */
export const isRequiredColumn = (c: DbColumn) => !c.nullable && c.default === null && !c.autoIncrement && !c.generated;

const key = (schema: string | null, name: string) => `${schema ?? ''}.${name}`.toLowerCase();
