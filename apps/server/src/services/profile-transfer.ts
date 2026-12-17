import { randomUUID } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import { findVariables } from '@sync-link/core';
import {
  PROFILE_EXPORT_FORMAT,
  PROFILE_EXPORT_VERSION,
  profileExportSchema,
  type ImportProfilesInput,
  type ProfileExport,
  type ProfileImportItem,
  type ProfileImportResult,
  type ProfileTable,
  type VariableDefinition,
} from '@sync-link/protocol';
import type { Db } from '../db';
import { profiles, userVariables } from '../db/schema';
import { badRequest } from '../lib/errors';
import { findProfile } from './profiles';
import { listVariables } from './variables';

/** Sync profiles to and from a file (protocol/src/profile-export.ts says what is in it). */

const MAX_NAME = 100;
const MAX_VARIABLES = 100;

/** Names of the user variables in row filters and insert defaults, built-in fields included. */
function usedVariables(lists: ProfileTable[][]): Set<string> {
  const texts = lists.flat().flatMap((t) => [t.filter, ...Object.values(t.insertDefaults)]);
  const names = texts.flatMap((text) => findVariables(text).map((v) => v.name));
  return new Set(names.filter((n) => n.startsWith('user.')).map((n) => n.slice('user.'.length)));
}

/** The saved draft of one profile, or of all. */
export function exportProfiles(db: Db, id?: string): ProfileExport {
  const rows = id !== undefined ? [findProfile(db, id)] : db.select().from(profiles).orderBy(asc(sql`lower(${profiles.name})`)).all();
  const used = usedVariables(rows.map((p) => p.draft));
  return {
    format: PROFILE_EXPORT_FORMAT,
    version: PROFILE_EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    profiles: rows.map((p) => ({ name: p.name, description: p.description, tables: p.draft })),
    variables: listVariables(db).filter((v) => used.has(v.name)),
  };
}

function readFile(input: unknown): ProfileExport {
  const head = (typeof input === 'object' && input !== null ? input : {}) as { format?: unknown; version?: unknown };
  if (head.format !== PROFILE_EXPORT_FORMAT) throw badRequest('This is not a file with exported sync profiles', 'not_a_profile_file');
  if (typeof head.version === 'number' && head.version > PROFILE_EXPORT_VERSION) {
    throw badRequest('The file was exported by a newer version of sync-link', 'profile_file_newer');
  }
  const result = profileExportSchema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    const first = issues[0];
    throw badRequest(`The file is damaged: ${first?.path ? `${first.path}: ` : ''}${first?.message ?? 'invalid'}`, 'profile_file_invalid', issues);
  }
  return result.data;
}

/**
 * Imports profiles as drafts (devices get nothing before they are published) and defines the user
 * variables they need that are missing. All or nothing.
 */
export function importProfiles(db: Db, input: ImportProfilesInput): ProfileImportResult {
  const file = readFile(input.file);
  const actions = input.actions ?? file.profiles.map(() => 'create' as const);
  if (actions.length !== file.profiles.length) throw badRequest('There must be one action per profile of the file');

  return db.transaction((tx) => {
    const existing = tx.select({ id: profiles.id, name: profiles.name }).from(profiles).all();
    const find = (name: string) => existing.find((p) => p.name === name) ?? existing.find((p) => p.name.toLowerCase() === name.toLowerCase());
    // Names a copy must not take: also those of the file's other profiles.
    const reserved = new Set([...existing, ...file.profiles].map((p) => p.name.toLowerCase()));
    const freeName = (name: string) => {
      if (!find(name)) return name;
      for (let n = 2; ; n++) {
        const suffix = ` (${n})`;
        const candidate = name.slice(0, MAX_NAME - suffix.length).trimEnd() + suffix;
        if (reserved.has(candidate.toLowerCase())) continue;
        reserved.add(candidate.toLowerCase());
        return candidate;
      }
    };

    const items = file.profiles.map((p, i): ProfileImportItem => {
      const action = actions[i]!;
      const old = find(p.name);
      const item = { name: p.name, tableCount: p.tables.length, exists: old !== undefined, newName: freeName(p.name), action };
      let profileId: string | null = null;
      if (action === 'replace') {
        if (!old) throw badRequest(`There is no profile "${p.name}" to replace`, 'profile_not_found');
        if (!input.dryRun) {
          profileId = old.id;
          tx.update(profiles).set({ description: p.description, draft: p.tables, updatedAt: new Date() }).where(eq(profiles.id, old.id)).run();
        }
      } else if (action === 'create' && !input.dryRun) {
        profileId = randomUUID();
        tx.insert(profiles).values({ id: profileId, name: item.newName, description: p.description, draft: p.tables }).run();
      }
      return { ...item, profileId };
    });

    const used = usedVariables(file.profiles.filter((_, i) => actions[i] !== 'skip').map((p) => p.tables));
    const defined = tx.select().from(userVariables).all();
    const state = (v: VariableDefinition) => {
      const old = defined.find((d) => d.name.toLowerCase() === v.name.toLowerCase());
      return !old ? 'new' : old.type === v.type ? 'exists' : 'otherType';
    };
    const needed = file.variables.filter((v) => used.has(v.name));
    const missing = needed.filter((v) => state(v) === 'new');
    if (defined.length + missing.length > MAX_VARIABLES) throw badRequest(`There can be at most ${MAX_VARIABLES} user variables`, 'too_many_variables');
    if (!input.dryRun) {
      const next = Math.max(-1, ...defined.map((d) => d.position)) + 1;
      missing.forEach((v, i) => tx.insert(userVariables).values({ ...v, position: next + i }).run());
    }
    return { profiles: items, variables: needed.map((v) => ({ name: v.name, type: v.type, state: state(v) })) };
  });
}
