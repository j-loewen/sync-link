import { z } from 'zod';
import { passwordSchema, usernameSchema } from './admin-auth';

/** Admin API: sync users, their variables and devices (admin port). */

export const VARIABLE_TYPES = ['string', 'number', 'boolean'] as const;
export type VariableType = (typeof VARIABLE_TYPES)[number];

/** Names filters can use as {{user.<name>}} besides the variables. */
export const BUILT_IN_USER_FIELDS = ['id', 'username', 'displayName'] as const;

export const variableNameSchema = z
  .string()
  .trim()
  .min(1, 'Required')
  .max(64, 'At most 64 characters')
  .regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, 'Letters, digits and underscore; not starting with a digit')
  .refine((n) => !(BUILT_IN_USER_FIELDS as readonly string[]).includes(n), 'This name is built in');

export const variableDefinitionSchema = z.object({
  name: variableNameSchema,
  type: z.enum(VARIABLE_TYPES),
  description: z.string().trim().max(200).default(''),
});
export type VariableDefinition = z.infer<typeof variableDefinitionSchema>;

/** PUT /api/variables: the whole list, in display order. Values of removed variables are dropped. */
export const putVariablesSchema = z
  .array(variableDefinitionSchema)
  .max(100)
  .refine((list) => new Set(list.map((v) => v.name.toLowerCase())).size === list.length, 'Variable names must be unique');

export const variableValueSchema = z.union([z.string().max(1000), z.number().finite(), z.boolean(), z.null()]);
export type VariableValue = z.infer<typeof variableValueSchema>;

export const createSyncUserSchema = z.object({
  username: usernameSchema,
  displayName: z.string().trim().max(100).default(''),
  password: passwordSchema,
  enabled: z.boolean().default(true),
  variables: z.record(z.string(), variableValueSchema).default({}),
  profileId: z.string().nullable().default(null),
});
export type CreateSyncUserInput = z.input<typeof createSyncUserSchema>;

/** PATCH /api/users/:id; `variables` replaces all values. */
export const updateSyncUserSchema = z.object({
  username: usernameSchema.optional(),
  displayName: z.string().trim().max(100).optional(),
  password: passwordSchema.optional(),
  enabled: z.boolean().optional(),
  variables: z.record(z.string(), variableValueSchema).optional(),
  /** The user's sync profile; null = none. */
  profileId: z.string().nullable().optional(),
});
export type UpdateSyncUserInput = z.infer<typeof updateSyncUserSchema>;

export interface SyncUserDto {
  id: string;
  username: string;
  displayName: string;
  enabled: boolean;
  /** external: imported from the user source; only its profile can be changed here. */
  source: 'local' | 'external';
  /** External users the source no longer returns (disabled since then). */
  missingSince: string | null;
  variables: Record<string, VariableValue>;
  profileId: string | null;
  deviceCount: number;
  /** Latest sign-in or sync of any of the user's devices (ISO 8601). */
  lastSeenAt: string | null;
  createdAt: string;
}

export interface DeviceDto {
  id: string;
  userId: string;
  username: string;
  /** The installation's own id (chosen by the client library). */
  clientId: string;
  name: string;
  platform: string;
  clientVersion: string;
  blocked: boolean;
  createdAt: string;
  lastSeenAt: string | null;
  lastIp: string | null;
  /** Profile version the device was last moved to (its handshake), null before its first one. */
  synced: { profileId: string; profileName: string | null; version: number } | null;
  /** Last handshake or completed pull. */
  lastSyncAt: string | null;
  /** Connected for live notifications right now. */
  online: boolean;
  /** The device's latest request failed: when and why (cleared by the next successful one). */
  lastError: { at: string; kind: string; code: string | null; message: string | null } | null;
}

/** PATCH /api/devices/:id */
export const updateDeviceSchema = z.object({
  blocked: z.boolean().optional(),
  name: z.string().trim().min(1).max(100).optional(),
});
export type UpdateDeviceInput = z.infer<typeof updateDeviceSchema>;
