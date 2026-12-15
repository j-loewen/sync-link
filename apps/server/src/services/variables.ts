import { asc, eq } from 'drizzle-orm';
import type { VariableDefinition, VariableValue } from '@sync-link/protocol';
import type { Db } from '../db';
import { syncUsers, userVariables } from '../db/schema';
import { badRequest } from '../lib/errors';

export const listVariables = (db: Db): VariableDefinition[] =>
  db
    .select({ name: userVariables.name, type: userVariables.type, description: userVariables.description })
    .from(userVariables)
    .orderBy(asc(userVariables.position))
    .all();

/**
 * Replaces the variable definitions. Values of removed variables are dropped from every user,
 * and so are values that no longer fit a changed type.
 */
export function replaceVariables(db: Db, list: VariableDefinition[]): VariableDefinition[] {
  db.transaction((tx) => {
    tx.delete(userVariables).run();
    list.forEach((v, position) => tx.insert(userVariables).values({ ...v, position }).run());
    const defs = new Map(list.map((v) => [v.name, v]));
    for (const user of tx.select({ id: syncUsers.id, variables: syncUsers.variables }).from(syncUsers).all()) {
      const kept = Object.fromEntries(Object.entries(user.variables).filter(([name, value]) => defs.has(name) && fits(defs.get(name)!, value)));
      if (Object.keys(kept).length !== Object.keys(user.variables).length) {
        tx.update(syncUsers).set({ variables: kept }).where(eq(syncUsers.id, user.id)).run();
      }
    }
  });
  return listVariables(db);
}

const fits = (def: VariableDefinition, value: VariableValue) => value === null || typeof value === def.type;

/**
 * Checks a user's variable values against the definitions: only defined names, matching types.
 * Unset (null) values are left out.
 */
export function checkVariableValues(db: Db, values: Record<string, VariableValue>): Record<string, VariableValue> {
  const defs = new Map(listVariables(db).map((v) => [v.name, v]));
  const result: Record<string, VariableValue> = {};
  for (const [name, value] of Object.entries(values)) {
    const def = defs.get(name);
    if (!def) throw badRequest(`There is no user variable "${name}"`, 'unknown_variable', { name });
    if (!fits(def, value)) throw badRequest(`Variable "${name}" must be a ${def.type}`, 'variable_type', { name, type: def.type });
    if (value !== null) result[name] = value;
  }
  return result;
}
