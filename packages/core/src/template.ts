import { BUILT_IN_USER_FIELDS } from '@sync-link/protocol';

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
