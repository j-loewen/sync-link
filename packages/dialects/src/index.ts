import { MssqlDialect } from './mssql';
import { MysqlDialect } from './mysql';
import { OracleDialect } from './oracle';
import { PostgresDialect } from './postgres';
import { SqliteDialect } from './sqlite';
import type { Dialect, DialectSettings } from './types';

export * from './types';
export { sqliteLogicalType } from './sqlite/types';
export { postgresLogicalType } from './postgres/types';
export { mysqlLogicalType } from './mysql/types';
export { mssqlLogicalType } from './mssql/types';
export { oracleLogicalType } from './oracle/types';

export function createDialect(settings: DialectSettings): Dialect {
  switch (settings.type) {
    case 'sqlite':
      return new SqliteDialect(settings.file);
    case 'postgres':
      return new PostgresDialect(settings);
    case 'mysql':
      return new MysqlDialect(settings);
    case 'mssql':
      return new MssqlDialect(settings);
    case 'oracle':
      return new OracleDialect(settings);
  }
}
