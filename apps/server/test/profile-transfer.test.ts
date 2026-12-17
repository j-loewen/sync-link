import { afterEach, describe, expect, it } from 'vitest';
import type { ProfileDto, ProfileExport, ProfileImportResult, ProfileSummaryDto, ProfileTable, SyncUserDto, VariableDefinition } from '@sync-link/protocol';
import { client, makeApps } from './helpers';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** A signed-in admin of a server of its own (no target database: moving profiles does not need it). */
async function server() {
  const apps = await makeApps();
  cleanups.push(apps.close);
  const browser = client(apps.admin);
  await browser.setup();
  const get = async <T>(url: string) => (await browser.get(url)).json() as T;
  const create = async (name: string, tables: ProfileTable[], description = '') => {
    const { id } = (await browser.post('/api/profiles', { name })).json() as ProfileDto;
    return (await browser.put(`/api/profiles/${id}`, { name, description, tables })).json() as ProfileDto;
  };
  const load = (body: unknown) => browser.post('/api/profiles/import', body);
  const names = async () => (await get<ProfileSummaryDto[]>('/api/profiles')).map((p) => p.name);
  return { ...apps, browser, get, create, load, names };
}

const column = (name: string) => ({ name, clientName: name, mode: 'inherit' as const, conflictPolicy: null });
const customers: ProfileTable = {
  schema: 'dbo',
  name: 'Kunden',
  clientName: 'customers',
  direction: 'twoWay',
  conflictPolicy: 'lastWriteWins',
  filter: 'region_id = {{user.region_id}} AND owner = {{user.username}}',
  columns: [{ ...column('id'), conflictPolicy: 'serverWins' }, { ...column('Straße'), clientName: 'street', mode: 'readOnly' }],
  insertDefaults: { created_by: '{{ user.staff_no }}', origin: 'device' },
};
const regions: ProfileTable = { ...customers, name: 'regions', clientName: 'regions', filter: '', insertDefaults: {} };
const VARIABLES: VariableDefinition[] = [
  { name: 'unused', type: 'string', description: '' },
  { name: 'region_id', type: 'number', description: 'Region' },
  { name: 'staff_no', type: 'string', description: '' },
];

async function exported() {
  const source = await server();
  await source.browser.put('/api/variables', VARIABLES);
  const field = await source.create('Field service', [customers, regions], 'Technicians');
  await source.create('Office', [regions]);
  return { source, field, all: await source.get<ProfileExport>('/api/profiles/export'), one: await source.get<ProfileExport>(`/api/profiles/${field.id}/export`) };
}

describe('exporting profiles', () => {
  it('gives the drafts and the variables they use, nothing of the server', async () => {
    const { source, field, all, one } = await exported();
    expect(all).toEqual({
      format: 'sync-link-profiles',
      version: 1,
      exportedAt: expect.any(String),
      profiles: [
        { name: 'Field service', description: 'Technicians', tables: [customers, regions] },
        { name: 'Office', description: '', tables: [regions] },
      ],
      variables: VARIABLES.slice(1),
    });
    expect(one.profiles.map((p) => p.name)).toEqual(['Field service']);
    expect(JSON.stringify(one)).not.toContain(field.id);
    expect((await source.browser.get('/api/profiles/nope/export')).json().error).toBe('profile_not_found');
  });
});

describe('importing profiles', () => {
  it('brings them to another server as drafts, with their variables', async () => {
    const { all } = await exported();
    const other = await server();
    await other.browser.put('/api/variables', [{ name: 'own', type: 'string' }, { name: 'staff_no', type: 'number' }]);

    const dry = (await other.load({ file: all, dryRun: true })).json() as ProfileImportResult;
    expect(dry).toEqual({
      profiles: [
        { name: 'Field service', tableCount: 2, exists: false, newName: 'Field service', action: 'create', profileId: null },
        { name: 'Office', tableCount: 1, exists: false, newName: 'Office', action: 'create', profileId: null },
      ],
      variables: [
        { name: 'region_id', type: 'number', state: 'new' },
        { name: 'staff_no', type: 'string', state: 'otherType' },
      ],
    });
    expect(await other.names()).toEqual([]);
    expect(await other.get<VariableDefinition[]>('/api/variables')).toHaveLength(2);

    const done = (await other.load({ file: all })).json() as ProfileImportResult;
    const profile = await other.get<ProfileDto>(`/api/profiles/${done.profiles[0]!.profileId}`);
    expect(profile).toMatchObject({ name: 'Field service', description: 'Technicians', tables: [customers, regions], userIds: [], published: null });
    // Missing variables are added at the end; existing ones keep their type.
    expect((await other.get<VariableDefinition[]>('/api/variables')).map((v) => `${v.name}:${v.type}`)).toEqual(['own:string', 'staff_no:number', 'region_id:number']);
    // Nothing is lost on the way.
    expect((await other.get<ProfileExport>('/api/profiles/export')).profiles).toEqual(all.profiles);
  });

  it('creates copies, replaces drafts or skips', async () => {
    const { source, field, all } = await exported();
    const anna = (await source.browser.post('/api/users', { username: 'anna', password: 'password123', profileId: field.id })).json() as SyncUserDto;
    await source.create('field service (2)', []);
    await source.browser.put(`/api/profiles/${field.id}`, { name: 'FIELD service', tables: [] });

    const res = (await source.load({ file: all, actions: ['create', 'skip'] })).json() as ProfileImportResult;
    expect(res.profiles).toMatchObject([{ exists: true, newName: 'Field service (3)' }, { exists: true, action: 'skip', profileId: null }]);
    expect(await source.names()).toEqual(['FIELD service', 'field service (2)', 'Field service (3)', 'Office']);

    // Replacing keeps the profile itself: id, name and users.
    const replaced = (await source.load({ file: all, actions: ['replace', 'skip'] })).json() as ProfileImportResult;
    expect(replaced.profiles[0]!.profileId).toBe(field.id);
    expect(await source.get<ProfileDto>(`/api/profiles/${field.id}`)).toMatchObject({ name: 'FIELD service', description: 'Technicians', tables: [customers, regions], userIds: [anna.id] });
  });

  it('keeps copies apart from the other names in the file and within the length limit', async () => {
    const { browser, create, load, names } = await server();
    const long = 'x'.repeat(100);
    await create('A', []);
    await create(long, []);
    const file = { format: 'sync-link-profiles', version: 1, profiles: [{ name: 'A', tables: [] }, { name: 'a (2)', tables: [] }, { name: long, tables: [] }] };
    expect((await load({ file })).statusCode).toBe(200);
    expect((await names()).sort()).toEqual(['A', 'A (3)', 'a (2)', long, `${'x'.repeat(96)} (2)`].sort());
    expect((await browser.get('/api/variables')).json()).toEqual([]);
  });

  it('changes nothing when a part cannot be imported', async () => {
    const { all } = await exported();
    const { browser, load, names } = await server();
    expect((await load({ file: all, actions: ['create', 'replace'] })).json().error).toBe('profile_not_found');
    expect((await load({ file: all, actions: ['create'] })).statusCode).toBe(400);
    await browser.put('/api/variables', Array.from({ length: 99 }, (_, i) => ({ name: `v${i}`, type: 'string' })));
    expect((await load({ file: all })).json().error).toBe('too_many_variables');
    expect(await names()).toEqual([]);
    expect(((await browser.get('/api/variables')).json() as unknown[]).length).toBe(99);
    // Only what the imported profiles use counts.
    expect((await load({ file: all, actions: ['skip', 'create'] })).statusCode).toBe(200);
    expect(await names()).toEqual(['Office']);
  });

  it('refuses other files', async () => {
    const { all } = await exported();
    const { load, names } = await server();
    const error = async (file: unknown) => (await load({ file })).json() as { error: string; message: string };
    for (const file of [null, [], 'text', {}, { format: 'other' }]) expect((await error(file)).error).toBe('not_a_profile_file');
    expect((await error({ ...all, version: 2 })).error).toBe('profile_file_newer');
    expect(await error({ ...all, profiles: [{ name: 'P', tables: [{ ...customers, direction: 'sideways' }] }] })).toMatchObject({
      error: 'profile_file_invalid',
      message: expect.stringContaining('profiles.0.tables.0.direction'),
    });
    expect((await error({ ...all, profiles: [] })).error).toBe('profile_file_invalid');
    expect((await error({ ...all, profiles: [...all.profiles, { name: 'OFFICE', tables: [] }] })).error).toBe('profile_file_invalid');
    expect(await names()).toEqual([]);
  });

  it('is for the admin only', async () => {
    const { admin } = await server();
    const stranger = client(admin);
    expect((await stranger.get('/api/profiles/export')).statusCode).toBe(401);
    expect((await stranger.get('/api/profiles/x/export')).statusCode).toBe(401);
    expect((await stranger.post('/api/profiles/import', { file: {} })).statusCode).toBe(401);
  });
});
