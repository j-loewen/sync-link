import { randomUUID } from 'node:crypto';
import { and, count, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { QueryResult } from '@sync-link/dialects';
import {
  MAX_SOURCE_USERS,
  USER_SOURCE_COLUMNS,
  type UserSourceColumn,
  type UserSourceConfig,
  type UserSourceDto,
  type UserSourceField,
  type UserSourceIssue,
  type UserSourceIssueCode,
  type UserSourceRefresh,
  type UserSourceTest,
  type VariableDefinition,
  type VariableValue,
} from '@sync-link/protocol';
import { hashKind, sourceHash } from '../auth/password-hashes';
import type { Db } from '../db';
import { profiles, syncUsers } from '../db/schema';
import { HttpError, notFound } from '../lib/errors';
import type { LiveHub } from '../live/hub';
import { childLogger, type Logger } from '../logger';
import type { TargetDb } from '../target/target-db';
import { getSetting, setSetting } from './settings';
import { listVariables } from './variables';

/**
 * The external user source (docs/administration.md, "User source"): a read-only query on the
 * target database returns another application's users; they are imported as external sync users
 * and refreshed on a timer, on demand and when a sign-in fails. The server keeps working on the
 * imported users while the database is down.
 *
 * A refresh changes nothing when the query fails, misses a required column, returns too many rows
 * or suddenly none: a broken query must never disable every user. Users it no longer returns are
 * disabled, not deleted (devices and profile stay), and come back when it returns them again.
 */

const CONFIG_KEY = 'user_source';
const STATUS_KEY = 'user_source_status';
const DEFAULT_CONFIG: UserSourceConfig = { enabled: false, query: '', refreshMinutes: 15, defaultProfileId: null };
const SAMPLE_USERS = 20;

/** Logins of external users: what devices may send (sync-auth's deviceLoginSchema), without control characters. */
const externalUsername = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\p{Cc}]+$/u);

export interface SourceUser {
  username: string;
  displayName: string;
  enabled: boolean;
  /** As stored (see password-hashes.ts). */
  passwordHash: string;
  variables: Record<string, VariableValue>;
}

export interface SourceRead {
  columns: UserSourceColumn[];
  users: SourceUser[];
  issues: UserSourceIssue[];
  /** Stops the import. */
  fatal: UserSourceIssue | null;
}

const TRUE = new Set(['1', 'true', 't', 'yes', 'y', 'on']);
const FALSE = new Set(['0', 'false', 'f', 'no', 'n', 'off']);

function toBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return Number(value) !== 0;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (TRUE.has(v)) return true;
    if (FALSE.has(v)) return false;
  }
  return undefined;
}

function toText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  return undefined;
}

/** A source value as a variable of this type; undefined: does not fit. */
function toVariable(def: VariableDefinition, value: unknown): VariableValue | undefined {
  if (def.type === 'boolean') return toBoolean(value);
  if (def.type === 'number') {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'bigint') return Number(value);
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
    return undefined;
  }
  const text = toText(value);
  return text !== undefined && text.length <= 1000 ? text : undefined;
}

class Issues {
  private readonly map = new Map<string, UserSourceIssue>();
  add(code: UserSourceIssueCode, message: string, example: string | null = null, column: string | null = null) {
    const key = `${code}|${column ?? ''}`;
    const existing = this.map.get(key);
    if (existing) existing.count++;
    else this.map.set(key, { code, message, count: 1, example, column });
  }
  list() {
    return [...this.map.values()];
  }
}

const fatalIssue = (code: UserSourceIssueCode, message: string, column: string | null = null): UserSourceIssue => ({
  code,
  message,
  count: 1,
  example: null,
  column,
});

/**
 * Reads the users out of a query result: which column is what, the users with converted values,
 * and what is wrong. Pure; `localUsernames` are lower case.
 */
export function readSourceUsers(result: QueryResult, variables: VariableDefinition[], localUsernames: Set<string>): SourceRead {
  const fields = new Map<string, UserSourceField>(Object.entries(USER_SOURCE_COLUMNS).map(([field, name]) => [name, field as UserSourceField]));
  const defs = new Map(variables.map((v) => [v.name.toLowerCase(), v]));
  const columns: UserSourceColumn[] = result.columns.map((name) => {
    const field = fields.get(name.toLowerCase()) ?? null;
    const variable = field ? null : (defs.get(name.toLowerCase())?.name ?? null);
    return { name, field, variable };
  });
  // The first column of each kind counts (a query may return a name twice).
  const index = (field: UserSourceField) => columns.findIndex((c) => c.field === field);
  const at = { username: index('username'), passwordHash: index('passwordHash'), displayName: index('displayName'), enabled: index('enabled'), passwordSalt: index('passwordSalt') };
  const issues = new Issues();

  const missing = (['username', 'passwordHash'] as const).filter((f) => at[f] < 0).map((f) => USER_SOURCE_COLUMNS[f]);
  if (missing.length > 0) {
    const fatal = fatalIssue('missing_column', `The query must return the column(s) ${missing.join(', ')}`, missing.join(', '));
    return { columns, users: [], issues: [fatal], fatal };
  }
  if (result.truncated) {
    const fatal = fatalIssue('too_many_rows', `The query returns more than ${MAX_SOURCE_USERS} users`);
    return { columns, users: [], issues: [fatal], fatal };
  }

  const variableColumns = columns.flatMap((c, i) => (c.variable ? [{ i, column: c.name, def: defs.get(c.variable.toLowerCase())! }] : []));
  const seen = new Set<string>();
  const users: SourceUser[] = [];
  for (const row of result.rows) {
    const raw = toText(row[at.username]);
    const parsed = externalUsername.safeParse(raw ?? '');
    if (!parsed.success) {
      issues.add('invalid_username', 'Rows without a usable username (1-64 characters) are skipped', raw ?? null, USER_SOURCE_COLUMNS.username);
      continue;
    }
    const username = parsed.data;
    const lower = username.toLowerCase();
    if (seen.has(lower)) {
      issues.add('duplicate_username', 'Usernames returned more than once (case ignored): the first row counts', username, USER_SOURCE_COLUMNS.username);
      continue;
    }
    seen.add(lower);
    if (localUsernames.has(lower)) {
      issues.add('local_username', 'A local user has this username: the source row is skipped', username, USER_SOURCE_COLUMNS.username);
      continue;
    }
    const hash = toText(row[at.passwordHash])?.trim() ?? '';
    const salt = at.passwordSalt >= 0 ? (toText(row[at.passwordSalt]) ?? null) : null;
    const stored = hash === '' ? null : sourceHash(hash, salt);
    if (!stored) {
      issues.add('unknown_hash', 'Users without a password hash sync-link knows (bcrypt, argon2, sha256) are skipped', username, USER_SOURCE_COLUMNS.passwordHash);
      continue;
    }
    let enabled = true;
    if (at.enabled >= 0 && row[at.enabled] !== null && row[at.enabled] !== undefined) {
      const value = toBoolean(row[at.enabled]);
      if (value === undefined) issues.add('enabled_value', 'Values of enabled that are not yes/no disable the user', username, USER_SOURCE_COLUMNS.enabled);
      enabled = value ?? false;
    }
    const values: Record<string, VariableValue> = {};
    for (const { i, column, def } of variableColumns) {
      const value = row[i];
      if (value === null || value === undefined) continue;
      const converted = toVariable(def, value);
      if (converted === undefined || converted === null) {
        issues.add('variable_value', `Values that are not a ${def.type} are left unset`, username, column);
        continue;
      }
      values[def.name] = converted;
    }
    const displayName = (at.displayName >= 0 ? (toText(row[at.displayName]) ?? '') : '').trim().slice(0, 100);
    users.push({ username, displayName, enabled, passwordHash: stored, variables: values });
  }
  return { columns, users, issues: issues.list(), fatal: null };
}

const sameValues = (a: Record<string, VariableValue>, b: Record<string, VariableValue>) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.is(a[k], b[k]));
};

export class UserSource {
  private readonly log: Logger;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<UserSourceRefresh | null> | undefined;
  private lastStart = 0;
  private stopped = true;
  /** A failed sign-in refreshes at most this often. */
  signInRefreshMs = 30_000;

  constructor(
    private readonly db: Db,
    private readonly target: TargetDb,
    private readonly live: LiveHub,
    log: Logger,
  ) {
    this.log = childLogger(log, 'user-source');
  }

  config(): UserSourceConfig {
    return { ...DEFAULT_CONFIG, ...getSetting<UserSourceConfig>(this.db, CONFIG_KEY) };
  }

  dto(): UserSourceDto {
    const external = this.db.select({ n: count() }).from(syncUsers).where(eq(syncUsers.source, 'external')).get()?.n ?? 0;
    return { config: this.config(), lastRefresh: getSetting<UserSourceRefresh>(this.db, STATUS_KEY) ?? null, externalUsers: external };
  }

  /** Saves the settings and refreshes with them (turned off: disables the external users). */
  async save(config: UserSourceConfig): Promise<UserSourceDto> {
    if (config.defaultProfileId && !this.db.select({ id: profiles.id }).from(profiles).where(eq(profiles.id, config.defaultProfileId)).get()) {
      throw notFound('No such profile', 'profile_not_found');
    }
    setSetting(this.db, CONFIG_KEY, config);
    await this.refresh();
    this.schedule();
    return this.dto();
  }

  /** Runs a query and says what it would import; changes nothing. Throws 400 query_invalid, 503. */
  async test(query: string): Promise<UserSourceTest> {
    const read = await this.read(query);
    return {
      columns: read.columns,
      userCount: read.users.length,
      users: read.users
        .slice(0, SAMPLE_USERS)
        .map((u) => ({ username: u.username, displayName: u.displayName, enabled: u.enabled, hash: hashKind(u.passwordHash)!, variables: u.variables as Record<string, string | number | boolean> })),
      issues: read.issues,
      fatal: read.fatal !== null,
    };
  }

  private async read(query: string): Promise<SourceRead> {
    const result = await this.target.run((d) => d.runQuery(query, MAX_SOURCE_USERS));
    const locals = this.db.select({ username: syncUsers.username }).from(syncUsers).where(eq(syncUsers.source, 'local')).all();
    return readSourceUsers(result, listVariables(this.db), new Set(locals.map((u) => u.username.toLowerCase())));
  }

  /** Imports the users now (one refresh at a time; a call during one waits for it). Null: the source is off and has no users. */
  refresh(): Promise<UserSourceRefresh | null> {
    this.running ??= this.run().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /**
   * For a failed sign-in: refreshes unless that happened in the last 30 seconds (a new user or a
   * changed password works right away). True when it refreshed successfully.
   */
  async refreshForSignIn(): Promise<boolean> {
    if (!this.config().enabled) return false;
    if (this.running) return (await this.running)?.ok ?? false;
    if (Date.now() - this.lastStart < this.signInRefreshMs) return false;
    return (await this.refresh())?.ok ?? false;
  }

  private async run(): Promise<UserSourceRefresh | null> {
    this.lastStart = Date.now();
    const config = this.config();
    const at = new Date();
    const empty = { at: at.toISOString(), added: 0, updated: 0, disabled: 0, unchanged: 0, skipped: 0, issues: [] as UserSourceIssue[] };
    let status: UserSourceRefresh;
    let changed: string[] = [];

    if (!config.enabled) {
      const disabled = this.disableExternal(at, new Set());
      if (disabled.length === 0) return null;
      status = { ...empty, ok: true, error: null, errorCode: null, disabled: disabled.length };
      changed = disabled;
    } else {
      let read: SourceRead | undefined;
      try {
        read = await this.read(config.query);
      } catch (err) {
        const code = err instanceof HttpError ? err.code : 'internal';
        if (!(err instanceof HttpError)) this.log.error({ err }, 'user source failed');
        status = { ...empty, ok: false, error: (err as Error).message, errorCode: code };
      }
      if (read) {
        const externalCount = this.db.select({ n: count() }).from(syncUsers).where(and(eq(syncUsers.source, 'external'), isNull(syncUsers.missingSince))).get()?.n ?? 0;
        const fatal = read.fatal ?? (read.users.length === 0 && externalCount > 0 ? fatalIssue('no_rows', 'The query returned no users: nothing was changed') : null);
        if (fatal) {
          status = { ...empty, ok: false, error: fatal.message, errorCode: fatal.code, issues: read.issues.concat(read.fatal ? [] : [fatal]) };
        } else {
          const result = this.apply(read.users, config, at);
          changed = result.changed;
          status = { ...empty, ...result.counts, ok: true, error: null, errorCode: null, issues: read.issues, skipped: read.issues.filter((i) => !['variable_value', 'enabled_value'].includes(i.code)).reduce((n, i) => n + i.count, 0) };
        }
      }
    }

    status = status!;
    setSetting(this.db, STATUS_KEY, status);
    if (status.ok) this.log.info({ added: status.added, updated: status.updated, disabled: status.disabled }, 'users refreshed');
    else this.log.warn({ error: status.error }, 'user source refresh failed; users unchanged');
    if (changed.length > 0) {
      // Disabled users are disconnected; users with other values or back again sync.
      this.live.recheck();
      this.live.notifyUsers(changed);
    }
    return status;
  }

  /** Writes the users of a successful read; returns the counts and the ids whose devices must hear of it. */
  private apply(users: SourceUser[], config: UserSourceConfig, at: Date) {
    const counts = { added: 0, updated: 0, disabled: 0, unchanged: 0 };
    const changed: string[] = [];
    const defaultProfile = config.defaultProfileId && this.db.select({ id: profiles.id }).from(profiles).where(eq(profiles.id, config.defaultProfileId)).get() ? config.defaultProfileId : null;
    this.db.transaction((tx) => {
      const existing = new Map(
        tx
          .select()
          .from(syncUsers)
          .where(eq(syncUsers.source, 'external'))
          .all()
          .map((u) => [u.username.toLowerCase(), u]),
      );
      const seen = new Set<string>();
      for (const user of users) {
        const old = existing.get(user.username.toLowerCase());
        if (!old) {
          const id = randomUUID();
          tx.insert(syncUsers)
            .values({ id, source: 'external', username: user.username, displayName: user.displayName, passwordHash: user.passwordHash, enabled: user.enabled, variables: user.variables, profileId: defaultProfile })
            .run();
          seen.add(id);
          counts.added++;
          continue;
        }
        seen.add(old.id);
        const same =
          old.username === user.username &&
          old.displayName === user.displayName &&
          old.passwordHash === user.passwordHash &&
          old.enabled === user.enabled &&
          old.missingSince === null &&
          sameValues(old.variables, user.variables);
        if (same) {
          counts.unchanged++;
          continue;
        }
        tx.update(syncUsers)
          .set({ username: user.username, displayName: user.displayName, passwordHash: user.passwordHash, enabled: user.enabled, variables: user.variables, missingSince: null, updatedAt: at })
          .where(eq(syncUsers.id, old.id))
          .run();
        counts.updated++;
        if (old.enabled !== user.enabled || old.missingSince !== null || !sameValues(old.variables, user.variables)) changed.push(old.id);
      }
      const disabled = this.disableExternal(at, seen, tx);
      counts.disabled = disabled.length;
      changed.push(...disabled);
    });
    return { counts, changed };
  }

  /** Disables the external users not in `keep` that are not missing yet; returns their ids. */
  private disableExternal(at: Date, keep: Set<string>, tx: Pick<Db, 'select' | 'update'> = this.db): string[] {
    const gone = tx
      .select({ id: syncUsers.id })
      .from(syncUsers)
      .where(and(eq(syncUsers.source, 'external'), isNull(syncUsers.missingSince)))
      .all()
      .filter((u) => !keep.has(u.id))
      .map((u) => u.id);
    for (const id of gone) tx.update(syncUsers).set({ enabled: false, missingSince: at, updatedAt: at }).where(eq(syncUsers.id, id)).run();
    return gone;
  }

  /** Refreshes now and then every `refreshMinutes`. */
  start() {
    this.stopped = false;
    void this.refresh().finally(() => this.schedule());
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.stopped) return;
    const config = this.config();
    if (!config.enabled) return;
    this.timer = setTimeout(() => void this.refresh().finally(() => this.schedule()), config.refreshMinutes * 60_000);
    this.timer.unref();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
