import { z } from 'zod';
import { variableDefinitionSchema, type VariableType } from './admin-users';
import { saveProfileSchema } from './profile';

/**
 * Sync profiles as a file, to move them to another sync-link server or keep a copy: the saved
 * drafts and the definitions of the user variables they use. Not in it: users, variable values
 * and published versions (they belong to the server and its devices).
 */

export const PROFILE_EXPORT_FORMAT = 'sync-link-profiles';
/** Raise it when a server of this version could not read the file any more. */
export const PROFILE_EXPORT_VERSION = 1;

export const profileExportSchema = z.object({
  format: z.literal(PROFILE_EXPORT_FORMAT),
  version: z.literal(PROFILE_EXPORT_VERSION),
  exportedAt: z.string().max(64).default(''),
  profiles: z
    .array(saveProfileSchema)
    .min(1, 'The file has no profiles')
    .max(500)
    .refine((list) => new Set(list.map((p) => p.name.toLowerCase())).size === list.length, 'Profile names must be unique'),
  /** Definitions of the user variables the profiles use. */
  variables: z
    .array(variableDefinitionSchema)
    .max(100)
    .default([])
    .refine((list) => new Set(list.map((v) => v.name.toLowerCase())).size === list.length, 'Variable names must be unique'),
});
/** GET /api/profiles/export (all profiles), GET /api/profiles/:id/export */
export type ProfileExport = z.infer<typeof profileExportSchema>;

/**
 * What to do with a profile of the file:
 * - create: a new profile (with another name when its name is taken)
 * - replace: the draft of the profile with the same name; its users and published versions stay
 * - skip: nothing
 */
export const PROFILE_IMPORT_ACTIONS = ['create', 'replace', 'skip'] as const;
export type ProfileImportAction = (typeof PROFILE_IMPORT_ACTIONS)[number];

/** POST /api/profiles/import; `dryRun` only reports what is in the file and what it would meet. */
export const importProfilesSchema = z.object({
  /** The file's content; checked as profileExportSchema, with errors of its own. */
  file: z.unknown(),
  /** One per profile of the file, in its order; left out: create all. */
  actions: z.array(z.enum(PROFILE_IMPORT_ACTIONS)).optional(),
  dryRun: z.boolean().default(false),
});
export type ImportProfilesInput = z.input<typeof importProfilesSchema>;

export interface ProfileImportItem {
  /** Name in the file. */
  name: string;
  tableCount: number;
  /** A profile with this name exists: it can be replaced. */
  exists: boolean;
  /** The name a new profile gets: the same, or "<name> (2)" when that is taken. */
  newName: string;
  action: ProfileImportAction;
  /** The created or replaced profile; null when skipped or on a dry run. */
  profileId: string | null;
}

export interface ProfileImportResult {
  profiles: ProfileImportItem[];
  /**
   * The user variables used by the profiles that are not skipped. `new` ones are defined by the
   * import; with `otherType` one exists already and keeps its type.
   */
  variables: { name: string; type: VariableType; state: 'new' | 'exists' | 'otherType' }[];
}
