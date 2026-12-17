import { describe, expect, it } from 'vitest';
import type { ConflictDto, ProfileDto, PreviewResult, ProfileTable, SoftDeleteDto } from '@sync-link/protocol';
import { CUSTOMERS, PRODUCTS, REGIONS, TRACKED, WORK_ORDERS, world } from './sync-world';

const OVEN = '6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11';
const ON = { enabled: true, column: 'Deleted', value: '1' };
/** Customers and products have the database's column, work orders one of their own. */
const COLUMNS = `ALTER TABLE customers ADD deleted INTEGER DEFAULT 0 NOT NULL;
ALTER TABLE products ADD deleted INTEGER DEFAULT 0 NOT NULL;
ALTER TABLE work_orders ADD voided VARCHAR(5);`;
const OWN: ProfileTable = { ...WORK_ORDERS, conflictPolicy: 'manual', softDelete: { mode: 'on', column: 'voided', value: 'X' } };
const TABLES = [REGIONS, CUSTOMERS, OWN, PRODUCTS];

async function softWorld(tables = TABLES) {
  const w = await world({ tables, tracked: TRACKED, extraSql: COLUMNS });
  expect((await w.browser.put('/api/database/soft-delete', ON)).statusCode).toBe(200);
  await w.publish(tables);
  return w;
}

describe('soft delete', () => {
  it('marks rows devices delete; other devices lose them', async () => {
    const w = await softWorld();
    const d = await w.device('tablet-1');
    const other = await w.device('tablet-2');
    await d.sync();
    await other.sync();

    // Work orders refer to customer 1: removing the row would be refused.
    d.delete('customers', { id: 1 });
    d.delete('work_orders', { id: OVEN });
    await d.sync();
    expect(d.pushes.at(-1)!.results).toMatchObject([
      { status: 'applied', row: null },
      { status: 'applied', row: null },
    ]);
    expect(await w.other.get('SELECT id, deleted FROM customers WHERE id = 1')).toEqual({ id: 1, deleted: 1 });
    expect(await w.other.get('SELECT voided FROM work_orders WHERE id = ?', OVEN)).toEqual({ voided: 'X' });
    await w.expectInSync(d);

    await other.sync();
    expect(other.row('customers', { id: 1 })).toBeUndefined();
    expect(other.row('work_orders', { id: OVEN })).toBeUndefined();
    await w.expectInSync(other);
  });

  it('follows the marks other applications set and clear, also in tables devices only read', async () => {
    const w = await softWorld();
    await w.other.exec('UPDATE customers SET deleted = 1 WHERE id = 2');
    const d = await w.device();
    await d.sync();
    expect(d.row('customers', { id: 2 })).toBeUndefined();
    expect(d.row('customers', { id: 1 })).toBeDefined();

    await w.other.exec('UPDATE customers SET deleted = 0 WHERE id = 2');
    await w.other.exec('UPDATE customers SET deleted = 1 WHERE id = 1');
    await w.other.exec(`UPDATE products SET deleted = 1 WHERE sku = 'FLT-100'`);
    await d.sync();
    expect(d.row('customers', { id: 2 })).toBeDefined();
    expect(d.row('customers', { id: 1 })).toBeUndefined();
    expect(d.row('products', { sku: 'FLT-100' })).toBeUndefined();
    await w.expectInSync(d);

    // Turned off for the table: devices get every row its filter lets through.
    await w.publish([REGIONS, CUSTOMERS, OWN, { ...PRODUCTS, softDelete: { mode: 'off', column: null, value: null } }]);
    await d.sync();
    expect(d.row('products', { sku: 'FLT-100' })).toBeDefined();
    await w.expectInSync(d);
  });

  it('treats a marked row as deleted: updates are refused, deletes are done, an insert brings it back', async () => {
    const w = await softWorld();
    const d = await w.device();
    await d.sync();
    const order = d.row('work_orders', { id: OVEN })!;
    await w.other.exec('UPDATE customers SET deleted = 1 WHERE id = 1');
    await w.other.exec(`UPDATE work_orders SET voided = 'X', notes = 'old' WHERE id = '${OVEN}'`);
    d.update('customers', { id: 1 }, { email: 'late@example.com' });
    d.delete('work_orders', { id: OVEN });
    d.insert('work_orders', { ...order, note: 'again' });
    await d.sync();
    expect(d.pushes.at(-1)!.results).toMatchObject([{ status: 'rejected', reason: 'row_deleted', row: null }, { status: 'applied' }, { status: 'applied', row: { id: OVEN, note: 'again' } }]);
    expect(await w.other.get('SELECT voided, notes FROM work_orders WHERE id = ?', OVEN)).toEqual({ voided: null, notes: 'again' });
    await w.expectInSync(d);
  });

  it('marks the row when the admin decides a delete conflict for the device', async () => {
    const w = await softWorld();
    const d = await w.device();
    await d.sync();
    await w.other.exec(`UPDATE work_orders SET status = 'started' WHERE id = '${OVEN}'`);
    d.delete('work_orders', { id: OVEN });
    await d.sync();
    expect(d.row('work_orders', { id: OVEN })).toMatchObject({ status: 'started' });
    const [open] = (await w.browser.get('/api/conflicts?state=open')).json() as ConflictDto[];
    expect(open).toMatchObject({ kind: 'delete', column: null, deviceValue: null });
    expect((await w.browser.post(`/api/conflicts/${open!.id}/resolve`, { use: 'device' })).statusCode).toBe(200);
    expect(await w.other.get('SELECT status, voided FROM work_orders WHERE id = ?', OVEN)).toEqual({ status: 'started', voided: 'X' });
    await d.sync();
    expect(d.row('work_orders', { id: OVEN })).toBeUndefined();
    await w.expectInSync(d);
  });

  it('removes rows of a table that has it turned off', async () => {
    const w = await softWorld([REGIONS, CUSTOMERS, { ...OWN, softDelete: { mode: 'off', column: null, value: null } }]);
    const d = await w.device();
    await d.sync();
    d.delete('work_orders', { id: OVEN });
    await d.sync();
    expect(await w.other.get('SELECT count(*) AS n FROM work_orders WHERE id = ?', OVEN)).toEqual({ n: 0 });
  });

  it('takes effect when the profile is published again, and says which profiles need it', async () => {
    const w = await world({ tables: [REGIONS, CUSTOMERS], extraSql: COLUMNS });
    await w.other.exec('UPDATE customers SET deleted = 1 WHERE id = 2');
    const d = await w.device();
    await d.sync();
    expect((await w.browser.get('/api/database/soft-delete')).json()).toEqual({ setting: { enabled: false, column: '', value: '' }, outdated: [] });

    const saved = (await w.browser.put('/api/database/soft-delete', ON)).json() as SoftDeleteDto;
    expect(saved).toEqual({ setting: ON, outdated: [{ id: w.profile.id, name: 'Field service' }] });
    await d.sync();
    expect(d.row('customers', { id: 2 })).toBeDefined();

    expect((await w.publish([REGIONS, CUSTOMERS])).version).toBe(2);
    expect(((await w.browser.get('/api/database/soft-delete')).json() as SoftDeleteDto).outdated).toEqual([]);
    await d.sync();
    expect(d.row('customers', { id: 2 })).toBeUndefined();
    await w.expectInSync(d);

    // The preview shows the same rows.
    const preview = (await w.browser.post('/api/profiles/preview', { table: CUSTOMERS, userId: w.anna.id })).json() as PreviewResult;
    expect(preview.matching).toBe(1);
  });

  it('checks the setting and the tables', async () => {
    const w = await softWorld();
    expect((await w.browser.put('/api/database/soft-delete', { enabled: true, column: ' ', value: '1' })).statusCode).toBe(400);
    expect((await w.admin.inject('/api/database/soft-delete')).statusCode).toBe(401);
    const res = await w.browser.post('/api/profiles/validate', { tables: [REGIONS, { ...CUSTOMERS, softDelete: { mode: 'on', column: 'nope', value: null } }] });
    expect(res.json().issues).toMatchObject([{ severity: 'error', code: 'soft_delete_column', params: { column: 'nope' } }]);
    // A draft without a setting of its own stays as it was saved.
    const profile = (await w.browser.get(`/api/profiles/${w.profile.id}`)).json() as ProfileDto;
    expect(profile.published).toMatchObject({ draftChanged: false });
    expect(profile.tables[1]).not.toHaveProperty('softDelete');
  });
});
