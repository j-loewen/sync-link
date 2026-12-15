import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  DeviceDto,
  PreviewResult,
  ProfileDto,
  ProfileSummaryDto,
  ProfileTable,
  ProfileValidation,
  ProfileVersionDto,
  ProfileVersionSummaryDto,
  PublishResult,
  SyncUserDto,
} from '@sync-link/protocol';
import { profileVersions } from '../src/db/schema';
import { client, deviceClient, makeApps } from './helpers';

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
    await browser.post('/api/tracking/install', { tables: [{ name: 'customers' }, { name: 'regions' }] });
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

describe('change tracking warnings', () => {
  it('warn about tables whose changes are not tracked, or need a repair', async () => {
    const { browser, config } = await signedIn();
    await browser.put('/api/variables', [{ name: 'region_id', type: 'number' }]);
    const warnings = async () =>
      ((await browser.post('/api/profiles/validate', { tables: [customers, regions] })).json() as ProfileValidation).issues
        .filter((i) => i.code === 'not_tracked' || i.code === 'tracking_broken')
        .map((i) => `${i.code}:${i.table}`);
    expect(await warnings()).toEqual(['not_tracked:customers', 'not_tracked:regions']);
    await browser.post('/api/tracking/install', { tables: [{ name: 'customers' }, { name: 'regions' }] });
    expect(await warnings()).toEqual([]);
    const target = new Database(config.targetDb && 'file' in config.targetDb ? config.targetDb.file : '');
    target.exec('DROP TRIGGER _sl_del_regions');
    target.close();
    expect(await warnings()).toEqual(['tracking_broken:regions']);
  });
});

describe('filters', () => {
  it('are checked by the database', async () => {
    const { browser } = await signedIn();
    await browser.put('/api/variables', [{ name: 'region_id', type: 'number' }]);
    const check = async (filter: string) =>
      ((await browser.post('/api/profiles/validate', { tables: [{ ...customers, filter }, regions] })).json() as ProfileValidation).issues
        .filter((i) => i.severity === 'error')
        .map((i) => `${i.code}:${i.params?.message ?? i.params?.name ?? ''}`);
    expect(await check('region_id = {{user.region_id}} AND email LIKE \'%@%\'')).toEqual([]);
    expect(await check('regoin_id = {{user.region_id}}')).toEqual(['filter_invalid:no such column: regoin_id']);
    expect(await check("name = '{{user.username}}'")).toEqual(['variable_in_quotes:user.username']);
    // Unknown variables are reported once; the database is not asked.
    expect(await check('region_id = {{user.nope}}')).toEqual(['unknown_variable:user.nope']);
  });
});

describe('preview', () => {
  async function setUp() {
    const apps = await signedIn();
    await apps.browser.put('/api/variables', [{ name: 'region_id', type: 'number' }]);
    const anna = (await apps.browser.post('/api/users', { username: 'anna', password: 'password123', variables: { region_id: 1 } })).json() as SyncUserDto;
    const ben = (await apps.browser.post('/api/users', { username: 'ben', password: 'password123' })).json() as SyncUserDto;
    return { ...apps, anna, ben };
  }

  it('shows the rows a user would get, by their variables', async () => {
    const { browser, anna, ben } = await setUp();
    const res = await browser.post('/api/profiles/preview', { table: customers, userId: anna.id });
    expect(res.statusCode).toBe(200);
    const preview = res.json() as PreviewResult;
    expect(preview).toMatchObject({ matching: 2, total: 3, variables: [{ name: 'user.region_id', value: 1 }] });
    expect(preview.columns.map((c) => c.name)).toEqual(['id', 'name', 'region_id', 'email', 'phone']);
    expect(preview.rows.map((r) => r[1])).toEqual(['Bakery Miller', 'Garage Schmidt']);

    // Ben has no region: nothing, rather than everything.
    const none = (await browser.post('/api/profiles/preview', { table: customers, userId: ben.id })).json() as PreviewResult;
    expect(none).toMatchObject({ matching: 0, total: 3, rows: [], variables: [{ name: 'user.region_id', value: null }] });

    // Without a filter: all rows, limited.
    const all = (await browser.post('/api/profiles/preview', { table: { ...customers, filter: '' }, userId: ben.id, limit: 1 })).json() as PreviewResult;
    expect(all).toMatchObject({ matching: 3, total: 3, variables: [] });
    expect(all.rows).toHaveLength(1);
  });

  it('uses the device for {{device.id}}', async () => {
    const { browser, sync, anna } = await setUp();
    const table = { ...customers, filter: 'email = {{device.id}} OR {{device.id}} = \'tablet-7\'' };
    expect((await browser.post('/api/profiles/preview', { table, userId: anna.id })).json().error).toBe('device_required');
    await deviceClient(sync, 'tablet-7').login('anna');
    const [device] = (await browser.get(`/api/users/${anna.id}/devices`)).json() as DeviceDto[];
    const res = (await browser.post('/api/profiles/preview', { table, userId: anna.id, deviceId: device!.id })).json() as PreviewResult;
    expect(res).toMatchObject({ matching: 3, variables: [{ name: 'device.id', value: 'tablet-7' }] });
  });

  it('explains what keeps it from running', async () => {
    const { browser, anna } = await setUp();
    const error = async (body: Record<string, unknown>) => (await browser.post('/api/profiles/preview', { table: customers, userId: anna.id, ...body })).json().error;
    expect(await error({ table: { ...customers, filter: 'nope = 1' } })).toBe('filter_invalid');
    expect(await error({ table: { ...customers, filter: 'x = {{user.nope}}' } })).toBe('unknown_variable');
    expect(await error({ table: { ...customers, filter: "x = '{{user.id}}'" } })).toBe('variable_in_quotes');
    expect(await error({ table: { ...customers, name: 'gone' } })).toBe('table_missing');
    expect(await error({ table: { ...customers, columns: [] } })).toBe('no_columns');
    expect(await error({ userId: 'nobody' })).toBe('user_not_found');
    expect(await error({ deviceId: 'nothing' })).toBe('device_not_found');
  });
});

describe('publishing', () => {
  async function withDraft(tables: ProfileTable[]) {
    const apps = await signedIn();
    await apps.browser.put('/api/variables', [{ name: 'region_id', type: 'number' }]);
    const { id } = (await apps.browser.post('/api/profiles', { name: 'Field service' })).json() as ProfileDto;
    const save = async (t: ProfileTable[]) => expect((await apps.browser.put(`/api/profiles/${id}`, { name: 'Field service', tables: t })).statusCode).toBe(200);
    await save(tables);
    const publish = async (body: unknown = {}) => apps.browser.post(`/api/profiles/${id}/publish`, body);
    const profile = async () => (await apps.browser.get(`/api/profiles/${id}`)).json() as ProfileDto;
    return { ...apps, id, save, publish, profile };
  }

  it('creates versions with the changes devices have to make', async () => {
    const { browser, id, save, publish, profile } = await withDraft([customers, regions]);
    expect((await profile()).published).toBeNull();

    const dry = (await publish({ dryRun: true })).json() as PublishResult;
    expect(dry).toMatchObject({ published: false, unchanged: false, version: null });
    expect(dry.changes?.ops.map((o) => o.op)).toEqual(['createTable', 'createTable']);
    expect((await profile()).published).toBeNull();

    const first = (await publish()).json() as PublishResult;
    expect(first).toMatchObject({ published: true, version: 1, changes: { resnapshot: ['customers', 'regions'] } });
    expect((await profile()).published).toMatchObject({ version: 1, draftChanged: false });

    // The same again: nothing to publish.
    expect((await publish()).json()).toMatchObject({ published: false, unchanged: true, version: 1, changes: { ops: [], resnapshot: [] } });

    // A new device name for a column is a rename; the data stays on the device.
    const renamed = { ...customers, columns: customers.columns.map((c) => (c.name === 'phone' ? { ...c, clientName: 'phone_number' } : c)) };
    await save([renamed, regions]);
    expect((await profile()).published).toMatchObject({ version: 1, draftChanged: true });
    const second = (await publish()).json() as PublishResult;
    expect(second).toMatchObject({ published: true, version: 2, changes: { ops: [{ op: 'renameColumn', table: 'customers', column: 'phone', to: 'phone_number' }], resnapshot: [] } });

    const versions = (await browser.get(`/api/profiles/${id}/versions`)).json() as ProfileVersionSummaryDto[];
    expect(versions.map((v) => [v.version, v.tableCount])).toEqual([
      [2, 2],
      [1, 2],
    ]);
    const v2 = (await browser.get(`/api/profiles/${id}/versions/2`)).json() as ProfileVersionDto;
    expect(v2.changes.ops).toHaveLength(1);
    expect(v2.schema.tables[0]).toMatchObject({ name: 'customers', source: { name: 'customers' }, serverAssignedKey: true, filter: 'region_id = {{user.region_id}}' });
    expect(((await browser.get(`/api/profiles/${id}/versions/1`)).json() as ProfileVersionDto).changes.ops).toHaveLength(2);
    expect((await browser.get(`/api/profiles/${id}/versions/9`)).statusCode).toBe(404);
    expect((await browser.get(`/api/profiles/${id}/versions/x`)).statusCode).toBe(404);

    // Restoring version 1 makes its draft the draft; publishing it is version 3.
    const restored = (await browser.post(`/api/profiles/${id}/versions/1/restore`)).json() as ProfileDto;
    expect(restored.tables).toEqual([customers, regions]);
    expect(restored.published).toMatchObject({ version: 2, draftChanged: true });
    expect((await publish()).json()).toMatchObject({ version: 3, changes: { ops: [{ op: 'renameColumn', column: 'phone_number', to: 'phone' }] } });
    expect(((await browser.get('/api/profiles')).json() as ProfileSummaryDto[])[0]?.published).toMatchObject({ version: 3, draftChanged: false });
  });

  it('refuses a profile with errors', async () => {
    const { publish } = await withDraft([{ ...customers, filter: 'nope = 1' }]);
    const dry = (await publish({ dryRun: true })).json() as PublishResult;
    expect(dry).toMatchObject({ published: false, changes: null });
    expect(dry.issues.map((i) => i.code)).toContain('filter_invalid');
    const res = await publish();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'profile_invalid', details: { issues: expect.arrayContaining([expect.objectContaining({ code: 'filter_invalid' })]) } });
  });

  it('needs the database', async () => {
    const { browser } = await signedIn({ sample: false });
    const { id } = (await browser.post('/api/profiles', { name: 'P' })).json() as ProfileDto;
    expect((await browser.post(`/api/profiles/${id}/publish`, {})).statusCode).toBe(503);
  });

  it('removes the versions with the profile', async () => {
    const { browser, db, id, publish } = await withDraft([regions]);
    await publish();
    expect(db.select().from(profileVersions).all()).toHaveLength(1);
    await browser.delete(`/api/profiles/${id}`);
    expect(db.select().from(profileVersions).all()).toHaveLength(0);
  });
});
