import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import { afterEach, describe, expect, it } from 'vitest';
import { LIVE_CLOSE, type ProfileDto, type SyncUserDto, type UserSourceDto, type UserSourceTest, type VariableDefinition } from '@sync-link/protocol';
import { hashPassword } from '../src/auth/password';
import { hashKind, sourceHash, verifyUserPassword } from '../src/auth/password-hashes';
import { readSourceUsers } from '../src/services/user-source';
import { client, deviceClient, makeApps } from './helpers';

const SAMPLE = fs.readFileSync(path.resolve(__dirname, '../../../samples/sample.sql'), 'utf8');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

describe('password hashes of sync users', () => {
  it('verifies argon2, bcrypt and sha256 (plain and salted)', async () => {
    const argon = await hashPassword('secret-1');
    const bcrypt2y = bcrypt.hashSync('secret-2', 4).replace(/^\$2b\$/, '$2y$');
    const plain = sha256('secret-3').toUpperCase();
    const salted = sourceHash(sha256('NaCl' + 'secret-4'), 'NaCl')!;
    expect([argon, bcrypt2y, plain, salted].map(hashKind)).toEqual(['argon2', 'bcrypt', 'sha256', 'sha256']);
    expect(await verifyUserPassword(argon, 'secret-1')).toBe(true);
    expect(await verifyUserPassword(bcrypt2y, 'secret-2')).toBe(true);
    expect(await verifyUserPassword(plain, 'secret-3')).toBe(true);
    expect(await verifyUserPassword(salted, 'secret-4')).toBe(true);
    for (const hash of [argon, bcrypt2y, plain, salted]) expect(await verifyUserPassword(hash, 'wrong')).toBe(false);
    expect(await verifyUserPassword('plain-text-password', 'plain-text-password')).toBe(false);
    expect(sourceHash('md5:abc', null)).toBeNull();
    // A source cannot smuggle in the salted form itself.
    expect(sourceHash(salted, null)).toBeNull();
  });
});

describe('reading users from a query result', () => {
  const vars: VariableDefinition[] = [
    { name: 'region_id', type: 'number', description: '' },
    { name: 'team', type: 'string', description: '' },
    { name: 'lead', type: 'boolean', description: '' },
  ];
  const hash = sha256('x');

  it('maps columns by name and converts values', () => {
    const read = readSourceUsers(
      {
        columns: ['USERNAME', 'Password_Hash', 'display_name', 'enabled', 'region_id', 'Team', 'lead', 'other'],
        rows: [
          ['anna', hash, ' Anna Berg ', 1, '7', 12, 'yes', 'x'],
          ['ben@example.com', hash, null, 'false', 2n, null, 0, 'x'],
        ],
        truncated: false,
      },
      vars,
      new Set(),
    );
    expect(read.fatal).toBeNull();
    expect(read.columns.map((c) => [c.name, c.field, c.variable])).toEqual([
      ['USERNAME', 'username', null],
      ['Password_Hash', 'passwordHash', null],
      ['display_name', 'displayName', null],
      ['enabled', 'enabled', null],
      ['region_id', null, 'region_id'],
      ['Team', null, 'team'],
      ['lead', null, 'lead'],
      ['other', null, null],
    ]);
    expect(read.users).toEqual([
      { username: 'anna', displayName: 'Anna Berg', enabled: true, passwordHash: hash, variables: { region_id: 7, team: '12', lead: true } },
      { username: 'ben@example.com', displayName: '', enabled: false, passwordHash: hash, variables: { region_id: 2, lead: false } },
    ]);
    expect(read.issues).toEqual([]);
  });

  it('skips rows it cannot use and says why', () => {
    const read = readSourceUsers(
      {
        columns: ['username', 'password_hash', 'enabled', 'region_id'],
        rows: [
          ['anna', hash, 'maybe', 'north'],
          ['ANNA', hash, 1, 1],
          ['', hash, 1, 1],
          [null, hash, 1, 1],
          ['carl', 'secret', 1, 1],
          ['dora', null, 1, 1],
          ['Admin', hash, 1, 1],
        ],
        truncated: false,
      },
      vars,
      new Set(['admin']),
    );
    expect(read.users.map((u) => [u.username, u.enabled, u.variables])).toEqual([['anna', false, {}]]);
    expect(read.issues.map((i) => [i.code, i.count, i.example])).toEqual([
      ['enabled_value', 1, 'anna'],
      ['variable_value', 1, 'anna'],
      ['duplicate_username', 1, 'ANNA'],
      ['invalid_username', 2, ''],
      ['unknown_hash', 2, 'carl'],
      ['local_username', 1, 'Admin'],
    ]);
  });

  it('stops on missing columns and too many rows', () => {
    expect(readSourceUsers({ columns: ['login', 'password_hash'], rows: [], truncated: false }, vars, new Set()).fatal).toMatchObject({ code: 'missing_column', column: 'username' });
    expect(readSourceUsers({ columns: ['username', 'password_hash'], rows: [], truncated: true }, vars, new Set()).fatal).toMatchObject({ code: 'too_many_rows' });
  });
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const QUERY = 'SELECT login AS username, password_hash, full_name AS display_name, active AS enabled, region_id FROM technicians';

/** Server with the sample database, region_id defined, a profile; the technicians table is the source. */
async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-link-source-'));
  const file = path.join(dir, 'sample.db');
  const init = new Database(file);
  init.exec(SAMPLE);
  init.close();
  const apps = await makeApps({ DB_TYPE: 'sqlite', DB_FILE: file });
  apps.userSource.signInRefreshMs = 0;
  const other = new Database(file);
  // Technicians are referenced by work orders; the tests remove some.
  other.pragma('foreign_keys = OFF');
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }), apps.close, () => {
    other.close();
  });
  const browser = client(apps.admin);
  await browser.setup();
  await browser.put('/api/variables', [{ name: 'region_id', type: 'number' }]);
  const profile = (await browser.post('/api/profiles', { name: 'Field service' })).json() as ProfileDto;
  const save = async (extra: Record<string, unknown> = {}) => {
    const res = await browser.put('/api/user-source', { enabled: true, query: QUERY, refreshMinutes: 15, defaultProfileId: profile.id, ...extra });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as UserSourceDto;
  };
  const refresh = async () => (await browser.post('/api/user-source/refresh')).json() as UserSourceDto;
  const users = async () => (await browser.get('/api/users')).json() as SyncUserDto[];
  const user = async (name: string) => (await users()).find((u) => u.username === name)!;
  const login = (username: string, password = 'password123', clientId = 'tablet-1') => deviceClient(apps.sync, clientId).login(username, password);
  return { ...apps, other, browser, profile, save, refresh, users, user, login };
}

describe('the external user source', () => {
  it('is off until set up', async () => {
    const s = await setup();
    expect((await s.browser.get('/api/user-source')).json()).toEqual({
      config: { enabled: false, query: '', refreshMinutes: 15, defaultProfileId: null },
      lastRefresh: null,
      externalUsers: 0,
    });
    expect((await s.browser.put('/api/user-source', { enabled: true, query: ' ', refreshMinutes: 15, defaultProfileId: null })).statusCode).toBe(400);
  });

  it('tests a query without importing anything', async () => {
    const s = await setup();
    const res = await s.browser.post('/api/user-source/test', { query: QUERY });
    expect(res.statusCode, res.body).toBe(200);
    const test = res.json() as UserSourceTest;
    expect(test.userCount).toBe(2);
    expect(test.fatal).toBe(false);
    expect(test.users[0]).toEqual({ username: 'anna', displayName: 'Anna Berg', enabled: true, hash: 'bcrypt', variables: { region_id: 1 } });
    expect(JSON.stringify(test)).not.toContain('$2b$');
    expect(test.columns.find((c) => c.name === 'region_id')).toEqual({ name: 'region_id', field: null, variable: 'region_id' });
    expect(await s.users()).toEqual([]);

    const bad = await s.browser.post('/api/user-source/test', { query: 'DELETE FROM technicians' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('query_invalid');
    const missing = (await s.browser.post('/api/user-source/test', { query: 'SELECT login AS username FROM technicians' })).json() as UserSourceTest;
    expect(missing).toMatchObject({ fatal: true, issues: [{ code: 'missing_column', column: 'password_hash' }] });
  });

  it('imports the users, who can then sign in with their own password', async () => {
    const s = await setup();
    const dto = await s.save();
    expect(dto.lastRefresh).toMatchObject({ ok: true, added: 2, updated: 0, disabled: 0, issues: [] });
    expect(dto.externalUsers).toBe(2);
    const anna = await s.user('anna');
    expect(anna).toMatchObject({ source: 'external', displayName: 'Anna Berg', enabled: true, variables: { region_id: 1 }, profileId: s.profile.id, missingSince: null });

    expect((await s.login('anna')).statusCode).toBe(200);
    expect((await s.login('ANNA')).statusCode).toBe(200);
    expect((await s.login('anna', 'wrong-password')).statusCode).toBe(401);

    // Only the profile is sync-link's to change.
    const rename = await s.browser.patch(`/api/users/${anna.id}`, { displayName: 'Someone else' });
    expect(rename.statusCode).toBe(400);
    expect(rename.json()).toMatchObject({ error: 'external_user', details: { fields: ['displayName'] } });
    expect((await s.browser.patch(`/api/users/${anna.id}`, { profileId: null })).statusCode).toBe(200);
    expect((await s.refresh()).lastRefresh).toMatchObject({ ok: true, unchanged: 2 });
    expect((await s.user('anna')).profileId).toBeNull();
  });

  it('follows the source: changed values, disabled users, removed users and new ones', async () => {
    const s = await setup();
    await s.save();
    const tablet = deviceClient(s.sync, 'tablet-1');
    expect((await tablet.login('anna')).statusCode).toBe(200);
    const live = await s.sync.injectWS('/sync/v1/live', { headers: { authorization: `Bearer ${tablet.token()}` } });
    const closed = new Promise<number>((resolve) => live.on('close', (code) => resolve(code)));

    s.other.prepare("UPDATE technicians SET region_id = 2, full_name = 'Anna Berg-Lund' WHERE login = 'ben'").run();
    s.other.prepare("UPDATE technicians SET active = 0 WHERE login = 'anna'").run();
    expect((await s.refresh()).lastRefresh).toMatchObject({ ok: true, updated: 2, unchanged: 0 });
    expect(await closed).toBe(LIVE_CLOSE.forbidden);
    expect((await s.login('anna')).statusCode).toBe(403);
    expect(await s.user('ben')).toMatchObject({ displayName: 'Anna Berg-Lund', variables: { region_id: 2 } });

    s.other.prepare("DELETE FROM technicians WHERE login = 'ben'").run();
    expect((await s.refresh()).lastRefresh).toMatchObject({ ok: true, disabled: 1 });
    expect(await s.user('ben')).toMatchObject({ enabled: false, missingSince: expect.any(String) });
    expect((await s.login('ben')).statusCode).toBe(403);

    // A new technician (and a new password) works on the first sign-in.
    s.other.prepare("INSERT INTO technicians (id, login, full_name, region_id, password_hash) VALUES (3, 'carl', 'Carl Ny', 1, ?)").run(bcrypt.hashSync('carl-password', 4));
    expect((await s.login('carl', 'carl-password')).statusCode).toBe(200);
    s.other.prepare("UPDATE technicians SET active = 1, password_hash = ? WHERE login = 'anna'").run(bcrypt.hashSync('new-password', 4));
    expect((await s.login('anna', 'new-password')).statusCode).toBe(200);
    expect((await s.user('carl')).profileId).toBe(s.profile.id);
  });

  it('changes nothing when the query fails or suddenly returns nobody', async () => {
    const s = await setup();
    await s.save();
    s.other.prepare('DELETE FROM technicians').run();
    expect((await s.refresh()).lastRefresh).toMatchObject({ ok: false, errorCode: 'no_rows' });
    expect((await s.users()).map((u) => u.enabled)).toEqual([true, true]);

    const broken = await s.save({ query: 'SELECT login AS username, pw FROM technicians' });
    expect(broken.lastRefresh).toMatchObject({ ok: false, errorCode: 'query_invalid' });
    expect(broken.config.query).toContain('pw');
    expect((await s.users()).map((u) => u.enabled)).toEqual([true, true]);
  });

  it('keeps local users first and disables external users when turned off', async () => {
    const s = await setup();
    expect((await s.browser.post('/api/users', { username: 'ben', password: 'local-password', variables: {} })).statusCode).toBe(201);
    const dto = await s.save();
    expect(dto.lastRefresh).toMatchObject({ added: 1, skipped: 1, issues: [{ code: 'local_username', example: 'ben' }] });
    expect((await s.login('ben', 'local-password')).statusCode).toBe(200);
    expect((await s.login('ben')).statusCode).toBe(401);

    const off = await s.save({ enabled: false });
    expect(off.lastRefresh).toMatchObject({ ok: true, disabled: 1 });
    expect(await s.user('anna')).toMatchObject({ enabled: false, source: 'external' });
    expect((await s.login('anna')).statusCode).toBe(403);
    expect((await s.user('ben')).enabled).toBe(true);

    expect((await s.save()).lastRefresh).toMatchObject({ ok: true, updated: 1 });
    expect((await s.login('anna')).statusCode).toBe(200);
  });
});
