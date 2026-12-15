import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProfileDto, ProfileSummaryDto, ProfileTable, ProfileValidation, SyncUserDto } from '@sync-link/protocol';
import { client, makeApps } from './helpers';

const SAMPLE = fs.readFileSync(path.resolve(__dirname, '../../../samples/sample.sql'), 'utf8');

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Signed-in admin; with `sample`, the sample database as target. */
async function signedIn({ sample = true } = {}) {
  let env: Record<string, string> = {};
  if (sample) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-link-profiles-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'sample.db');
    const db = new Database(file);
    db.exec(SAMPLE);
    db.close();
    env = { DB_TYPE: 'sqlite', DB_FILE: file };
  }
  const apps = await makeApps(env);
  cleanups.push(apps.close);
  const browser = client(apps.admin);
  await browser.setup();
  return { ...apps, browser };
}

const column = (name: string, mode: ProfileTable['columns'][number]['mode'] = 'inherit') => ({ name, clientName: name, mode, conflictPolicy: null });

const customers: ProfileTable = {
  schema: null,
  name: 'customers',
  clientName: 'customers',
  direction: 'twoWay',
  conflictPolicy: 'serverWins',
  filter: 'region_id = {{user.region_id}}',
  columns: [column('id'), column('name'), column('region_id', 'readOnly'), column('email'), column('phone')],
  insertDefaults: { region_id: '{{user.region_id}}' },
};
const regions: ProfileTable = {
  schema: null,
  name: 'regions',
  clientName: 'regions',
  direction: 'serverToClient',
  conflictPolicy: 'serverWins',
  filter: '',
  columns: [column('id'), column('name')],
  insertDefaults: {},
};

describe('profiles', () => {
  it('are created, saved, listed and deleted', async () => {
    const { browser } = await signedIn();
    const created = await browser.post('/api/profiles', { name: 'Field service', description: 'Technicians' });
    expect(created.statusCode).toBe(201);
    const profile = created.json() as ProfileDto;
    expect(profile).toMatchObject({ name: 'Field service', tables: [], userIds: [] });

    const saved = await browser.put(`/api/profiles/${profile.id}`, { name: 'Field service', description: 'Technicians', tables: [customers, regions] });
    expect(saved.statusCode).toBe(200);
    expect(((await browser.get(`/api/profiles/${profile.id}`)).json() as ProfileDto).tables).toEqual([customers, regions]);
    expect((await browser.get('/api/profiles')).json()).toEqual([expect.objectContaining({ name: 'Field service', tableCount: 2, userCount: 0 })]);

    expect((await browser.delete(`/api/profiles/${profile.id}`)).statusCode).toBe(204);
    expect((await browser.get('/api/profiles')).json()).toEqual([]);
  });

  it('have unique names', async () => {
    const { browser } = await signedIn();
    await browser.post('/api/profiles', { name: 'Field service' });
    const dup = await browser.post('/api/profiles', { name: 'field SERVICE' });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error).toBe('profile_name_taken');
  });

  it('save drafts with problems (validation is separate)', async () => {
    const { browser } = await signedIn();
    const { id } = (await browser.post('/api/profiles', { name: 'P' })).json() as ProfileDto;
    const broken = { ...customers, name: 'does_not_exist', columns: [] };
    expect((await browser.put(`/api/profiles/${id}`, { name: 'P', tables: [broken] })).statusCode).toBe(200);
  });

  it('refuse a malformed draft', async () => {
    const { browser } = await signedIn();
    const { id } = (await browser.post('/api/profiles', { name: 'P' })).json() as ProfileDto;
    expect((await browser.put(`/api/profiles/${id}`, { name: 'P', tables: [{ ...customers, direction: 'sideways' }] })).statusCode).toBe(400);
  });

  it('are for the admin only', async () => {
    const { admin } = await signedIn({ sample: false });
    const stranger = client(admin);
    expect((await stranger.get('/api/profiles')).statusCode).toBe(401);
    expect((await stranger.post('/api/profiles/validate', { tables: [] })).statusCode).toBe(401);
  });
});

describe('profile validation', () => {
  it('checks against the database and the user variables', async () => {
    const { browser } = await signedIn();
    await browser.put('/api/variables', [{ name: 'region_id', type: 'number' }]);
    const ok = (await browser.post('/api/profiles/validate', { tables: [customers, regions] })).json() as ProfileValidation;
    // customers.id is INTEGER PRIMARY KEY: the database assigns it, which is only worth a warning.
    expect(ok).toEqual({ issues: [expect.objectContaining({ severity: 'warning', code: 'server_assigned_key', table: 'customers' })], databaseChecked: true });

    const res = (await browser.post('/api/profiles/validate', {
      tables: [{ ...customers, filter: 'region_id = {{user.area}}', columns: customers.columns.filter((c) => c.name !== 'id') }],
    })).json() as ProfileValidation;
    expect(res.issues.map((i) => i.code).sort()).toEqual(['primary_key_not_selected', 'reference_not_synced', 'server_assigned_key', 'unknown_variable']);
  });

  it('still checks what it can without a database', async () => {
    const { browser } = await signedIn({ sample: false });
    const res = (await browser.post('/api/profiles/validate', { tables: [{ ...regions, clientName: 'bad name' }] })).json() as ProfileValidation;
    expect(res.databaseChecked).toBe(false);
    expect(res.issues.map((i) => i.code)).toEqual(['invalid_client_name']);
  });
});

describe('profile assignment', () => {
  it('gives users a profile, from the profile or from the user', async () => {
    const { browser } = await signedIn();
    const profile = (await browser.post('/api/profiles', { name: 'P' })).json() as ProfileDto;
    const anna = (await browser.post('/api/users', { username: 'anna', password: 'password123', profileId: profile.id })).json() as SyncUserDto;
    const ben = (await browser.post('/api/users', { username: 'ben', password: 'password123' })).json() as SyncUserDto;
    expect(anna.profileId).toBe(profile.id);
    expect(ben.profileId).toBeNull();

    // Exactly these users: Anna loses it, Ben gets it.
    const set = (await browser.put(`/api/profiles/${profile.id}/users`, { userIds: [ben.id] })).json() as ProfileDto;
    expect(set.userIds).toEqual([ben.id]);
    expect(((await browser.get(`/api/users/${anna.id}`)).json() as SyncUserDto).profileId).toBeNull();

    await browser.patch(`/api/users/${anna.id}`, { profileId: profile.id });
    expect(((await browser.get('/api/profiles')).json() as ProfileSummaryDto[])[0]?.userCount).toBe(2);
  });

  it('refuses unknown profiles and users', async () => {
    const { browser } = await signedIn();
    const profile = (await browser.post('/api/profiles', { name: 'P' })).json() as ProfileDto;
    const anna = (await browser.post('/api/users', { username: 'anna', password: 'password123' })).json() as SyncUserDto;
    expect((await browser.patch(`/api/users/${anna.id}`, { profileId: 'nope' })).json().error).toBe('profile_not_found');
    expect((await browser.put(`/api/profiles/${profile.id}/users`, { userIds: ['nope'] })).json().error).toBe('user_not_found');
  });

  it('leaves users without a profile when it is deleted', async () => {
    const { browser } = await signedIn();
    const profile = (await browser.post('/api/profiles', { name: 'P' })).json() as ProfileDto;
    const anna = (await browser.post('/api/users', { username: 'anna', password: 'password123', profileId: profile.id })).json() as SyncUserDto;
    await browser.delete(`/api/profiles/${profile.id}`);
    expect(((await browser.get(`/api/users/${anna.id}`)).json() as SyncUserDto).profileId).toBeNull();
  });
});
