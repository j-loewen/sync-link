import { BUILT_IN_USER_FIELDS, type VariableValue } from '@sync-link/protocol';

/**
 * Variables in row filters and insert defaults: {{user.<field or variable>}} and {{device.id}}.
 * They are always bound as parameters, never pasted into SQL.
 */
const VARIABLE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g;

export interface TemplateVariable {
  /** "user.region_id" */
  name: string;
  /** Where it is in the text. */
  start: number;
  end: number;
}

export function findVariables(text: string): TemplateVariable[] {
  return [...text.matchAll(VARIABLE)].map((m) => ({ name: `${m[1]}.${m[2]}`, start: m.index, end: m.index + m[0].length }));
}

/** Every variable name usable in templates, given the defined user variables. */
export function availableVariables(userVariableNames: readonly string[]): string[] {
  return [...BUILT_IN_USER_FIELDS.map((f) => `user.${f}`), ...userVariableNames.map((n) => `user.${n}`), 'device.id'];
}

/** "{{user.id}}" exactly (surrounding whitespace allowed) → "user.id"; anything else is a literal value. */
export function asSingleVariable(text: string): string | null {
  const m = /^\s*\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}\s*$/.exec(text);
  return m ? `${m[1]}.${m[2]}` : null;
}

/** A row filter split at its variables, ready to be bound by a database adapter. */
export interface ParsedFilter {
  /** The SQL around the variables: `sql.length === variables.length + 1`. */
  sql: string[];
  /** The variables to bind, in order (a variable used twice is bound twice). */
  variables: string[];
  /**
   * Variables inside quotes ('...', "...", `...`): they would not be bound but read as text,
   * so the filter is wrong. They stay in `sql` as they are.
   */
  quoted: string[];
}

const VARIABLE_AT = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/y;

/**
 * Splits a filter at its variables. Text in quotes and in comments (-- and /* *\/) is skipped:
 * a variable there is not bound (in quotes it is reported, in comments it is ignored).
 */
export function parseFilter(text: string): ParsedFilter {
  const sql: string[] = [];
  const variables: string[] = [];
  const quoted: string[] = [];
  let piece = 0;
  let i = 0;
  const quoteEnd = (q: string) => {
    // Inside quotes; a doubled quote is an escaped one.
    let j = i + 1;
    for (;;) {
      if (j >= text.length) return text.length;
      if (text[j] === q) {
        if (text[j + 1] === q) j += 2;
        else return j + 1;
      } else j++;
    }
  };
  while (i < text.length) {
    const c = text[i]!;
    if (c === "'" || c === '"' || c === '`') {
      const end = quoteEnd(c);
      for (const v of findVariables(text.slice(i, end))) quoted.push(v.name);
      i = end;
    } else if (c === '-' && text[i + 1] === '-') {
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? text.length : nl;
    } else if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      i = close === -1 ? text.length : close + 2;
    } else if (c === '{' && text[i + 1] === '{') {
      VARIABLE_AT.lastIndex = i;
      const m = VARIABLE_AT.exec(text);
      if (m) {
        sql.push(text.slice(piece, i));
        variables.push(`${m[1]}.${m[2]}`);
        i += m[0].length;
        piece = i;
      } else i += 2;
    } else i++;
  }
  sql.push(text.slice(piece));
  return { sql, variables, quoted };
}

/** Who the variables are filled in for. */
export interface TemplateContext {
  user: { id: string; username: string; displayName: string; variables: Record<string, VariableValue> };
  /** The device's own id (the one its app chose); null where there is no device (e.g. a preview by user). */
  device: { id: string } | null;
}

/**
 * The value of every variable for a user and device. Unset user variables are null: a filter
 * comparing with them matches no rows (`x = NULL` is never true), so nothing leaks by mistake.
 */
export function templateValues({ user, device }: TemplateContext): Record<string, VariableValue> {
  const values: Record<string, VariableValue> = {
    'user.id': user.id,
    'user.username': user.username,
    'user.displayName': user.displayName,
    'device.id': device?.id ?? null,
  };
  for (const [name, value] of Object.entries(user.variables)) values[`user.${name}`] = value;
  return values;
}
