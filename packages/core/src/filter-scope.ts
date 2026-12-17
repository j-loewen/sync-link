import { parseFilter } from './template';

/**
 * Whether a row's match with a filter can change without the row itself changing: the filter reads
 * other tables (a subquery, a function of the database) or the current time. Devices learn of
 * changed rows only, so the server has them check their rows of such tables (docs/protocol.md,
 * "Checking rows").
 *
 * Only a filter made of the row's columns, values and functions known to depend on their
 * arguments alone gives false; anything unknown gives true, which only costs a check.
 */
export function dependsOnMoreThanRow(filter: string): boolean {
  // Variables are fixed values: the device loads the table again when one changes.
  const text = withoutComments(parseFilter(filter).sql.join(' ? '));
  const tokens = text.matchAll(/'((?:[^']|'')*)'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|[\p{L}_@#$][\p{L}\p{N}_@#$]*|\S/gu);
  let previous = '';
  for (const [token, literal] of tokens) {
    // 'now'::date, date 'today'
    if (literal !== undefined && TIME_LITERALS.has(literal.trim().toLowerCase())) return true;
    if (token === '(' && /["`\]\p{L}\p{N}_@#$]$/u.test(previous) && !PURE.has(previous.toUpperCase())) return true;
    if (NOT_THE_ROW.has(token.toUpperCase())) return true;
    previous = token;
  }
  return false;
}

/** Comments become spaces; quotes are respected. */
const withoutComments = (sql: string) => sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, (m) => (m.startsWith('--') || m.startsWith('/*') ? ' ' : m));

const words = (list: string) => new Set(list.trim().split(/\s+/));

const TIME_LITERALS = words('now today tomorrow yesterday');

/** Words that read other rows or the time without parentheses. */
const NOT_THE_ROW = words(`
  SELECT TABLE CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP LOCALTIME LOCALTIMESTAMP SYSDATE SYSTIMESTAMP
  UTC_DATE UTC_TIME UTC_TIMESTAMP ROWNUM`);

/** What may stand before "(": operators, types with a length, functions of their arguments alone. */
const PURE = words(`
  AND OR NOT IN IS LIKE ILIKE BETWEEN ESCAPE ANY ALL SOME ARRAY CASE WHEN THEN ELSE
  CAST TRY_CAST CONVERT TRY_CONVERT COALESCE ISNULL IFNULL NVL NVL2 NULLIF IIF IF
  UPPER LOWER LEN LENGTH CHAR_LENGTH CHARACTER_LENGTH DATALENGTH SUBSTRING SUBSTR LEFT RIGHT TRIM LTRIM RTRIM
  REPLACE CONCAT CHARINDEX INSTR POSITION PATINDEX
  ABS ROUND FLOOR CEIL CEILING MOD POWER SIGN GREATEST LEAST
  YEAR MONTH DAY DATEPART DATEADD DATEDIFF DATE_PART EXTRACT
  CHAR NCHAR VARCHAR NVARCHAR VARCHAR2 NVARCHAR2 CHARACTER BINARY VARBINARY
  DECIMAL NUMERIC NUMBER FLOAT DATETIME2 DATETIMEOFFSET`);
