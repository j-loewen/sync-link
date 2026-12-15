import { z } from 'zod';

/**
 * Sign-in to the admin web UI (admin port only). Devices never use these; they sign in on the
 * sync port with their own credentials.
 */

/** Header every mutating admin request must carry (CSRF defence together with SameSite cookies). */
export const CSRF_HEADER = 'x-sync-link-client';
export const CSRF_HEADER_VALUE = '1';

export const usernameSchema = z
  .string()
  .trim()
  .min(3, 'At least 3 characters')
  .max(32, 'At most 32 characters')
  .regex(/^[a-zA-Z0-9._-]+$/, 'Only letters, digits, dot, dash and underscore');

export const passwordSchema = z.string().min(8, 'At least 8 characters').max(256, 'At most 256 characters');

/** POST /api/auth/setup: creates the first admin account; refused once one exists. */
export const setupSchema = z.object({
  username: usernameSchema,
  password: passwordSchema,
});
export type SetupInput = z.infer<typeof setupSchema>;

/** POST /api/auth/login */
export const loginSchema = z.object({
  username: z.string().trim().min(1),
  password: z.string().min(1),
});
export type LoginInput = z.infer<typeof loginSchema>;

/** POST /api/auth/password: signs out the admin's other sessions. */
export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: passwordSchema,
});
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

/** GET /api/auth/status: public, tells the web app whether to show setup or sign-in. */
export interface AuthStatus {
  /** True until the first admin account exists; the setup page is open only then. */
  needsSetup: boolean;
}

/** GET /api/auth/me and the answer to setup and login. */
export interface AdminDto {
  id: string;
  username: string;
  createdAt: string;
}
