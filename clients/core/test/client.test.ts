import { describe, expect, it } from 'vitest';
import type { HandshakeResult, PullResult, PushInput, PushResult, SchemaOp, SchemaTable, SnapshotResult, WireRow } from '@sync-link/protocol';
import { MemoryStore, SyncClient, type Transport } from '../src';

const CUSTOMERS: SchemaTable = {
  name: 'customers',
  direction: 'twoWay',
  primaryKey: ['id'],
  serverAssignedKey: true,
  columns: [
    { name: 'id', type: { kind: 'int64' }, nullable: false, required: false, direction: 'twoWay' },
    { name: 'name', type: { kind: 'string', maxLength: 50 }, nullable: false, required: true, direction: 'twoWay' },
    { name: 'email', type: { kind: 'text' }, nullable: true, required: false, direction: 'twoWay' },
    { name: 'status', type: { kind: 'text' }, nullable: true, required: false, direction: 'serverToClient' },
  ],
};

/** A scripted server: answers handshakes from `handshakes` (the last one again and again), records pushes. */
function server(handshakes: Partial<HandshakeResult>[], rows: WireRow[] = []) {
  const pushes: PushInput[] = [];
  const requests: { path: string; body: unknown }[] = [];
  const pulls: PullResult[] = [];
  const hooks: { onPull?: () => Promise<unknown>; pushStatus?: number } = {};
  const transport: Transport = {
    async request(_method, path, body) {
      requests.push({ path, body });
      switch (path) {
        case '/sync/v1/login':
          return { status: 200, body: { token: 't', device: { id: 'd1', name: 'Tablet' }, user: { id: 'u1', username: 'anna', displayName: 'Anna' } } };
        case '/sync/v1/handshake': {
          const h = handshakes.length > 1 ? handshakes.shift()! : handshakes[0]!;
          const full: HandshakeResult = {
            serverTime: new Date().toISOString(),
            profile: { id: 'p', name: 'P', version: 1 },
            reset: false,
            ops: [],
            resnapshot: [],
            tables: { customers: 'h1' },
            installationId: 'i',
            cursor: 10,
            token: 'run',
            ...h,
          };
          return { status: 200, body: full };
        }
        case '/sync/v1/snapshot':
          return { status: 200, body: { rows, next: null } satisfies SnapshotResult };
        case '/sync/v1/pull':
          await hooks.onPull?.();
          return { status: 200, body: pulls.shift() ?? ({ changes: [], cursor: 10, more: false } satisfies PullResult) };
        case '/sync/v1/push': {
          const input = body as PushInput;
          if (hooks.pushStatus) return { status: hooks.pushStatus, body: { error: 'db_unavailable', message: 'down' } };
          pushes.push(input);
          const result: PushResult = {
            replayed: false,
            results: input.changes.map((c, i) =>
              c.op === 'insert' ? { status: 'applied', key: { id: 100 + i }, row: { ...c.row, id: 100 + i, status: 'new' } } : { status: 'applied' },
            ),
          };
          return { status: 200, body: result };
        }
        default:
          return { status: 404, body: { error: 'not_found' } };
      }
    },
  };
  return { transport, pushes, requests, hooks, queuePull: (p: PullResult) => pulls.push(p) };
}

const create: SchemaOp = { op: 'createTable', table: CUSTOMERS };

async function open(s: ReturnType<typeof server>) {
  const client = await SyncClient.open({ store: new MemoryStore(), transport: s.transport, deviceName: 'Tablet' });
  await client.login('anna', 'pw');
  return client;
}

describe('SyncClient: local changes', () => {
  it('sends the value before each change as its base, and the row as the device has it for a delete', async () => {
    const s = server([{ ops: [create], resnapshot: ['customers'] }, {}], [{ id: 1, name: 'A', email: 'a@x', status: 'open' }]);
    const client = await open(s);
    await client.sync();
    await client.update('customers', { id: 1 }, { email: 'b@x' });
    await client.update('customers', { id: 1 }, { email: 'c@x', name: 'B' });
    await client.delete('customers', { id: 1 });
    await client.sync();
    expect(s.pushes[0]!.changes.map((c) => [c.op, 'base' in c ? c.base : undefined])).toEqual([
      ['update', { email: 'a@x' }],
      ['update', { email: 'b@x', name: 'A' }],
      ['delete', { id: 1, name: 'B', email: 'c@x', status: 'open' }],
    ]);
  });

  it('folds changes into an insert not sent yet, and drops a row the server never got', async () => {
    const s = server([{ ops: [create] }, {}]);
    const client = await open(s);
    await client.sync();
    const a = await client.insert('customers', { name: 'A' });
    const b = await client.insert('customers', { name: 'B' });
    expect([a.id, b.id]).toEqual([-1, -2]);
    await client.update('customers', { id: -1 }, { email: 'a@x' });
    await client.delete('customers', { id: -2 });
    expect(await client.pendingChanges()).toBe(1);
    await client.sync();
    expect(s.pushes[0]!.changes).toEqual([{ op: 'insert', table: 'customers', row: { name: 'A', id: -1, email: 'a@x' }, changedAt: expect.any(String) }]);
    // The final key and the server's values.
    expect(await client.rows('customers')).toEqual([{ id: 100, name: 'A', email: 'a@x', status: 'new' }]);
  });

  it('keeps local values of changes made while rows arrive', async () => {
    const s = server([{ ops: [create], resnapshot: ['customers'] }, {}], [{ id: 1, name: 'A', email: 'a@x', status: 'open' }]);
    const client = await open(s);
    await client.sync();
    s.queuePull({ changes: [{ table: 'customers', op: 'upsert', row: { id: 1, name: 'A2', email: 'server@x', status: 'done' } }], cursor: 11, more: false });
    // The app writes while the pull is on its way.
    s.hooks.onPull = () => client.update('customers', { id: 1 }, { email: 'local@x' });
    await client.sync();
    expect(await client.get('customers', { id: 1 })).toEqual({ id: 1, name: 'A2', email: 'local@x', status: 'done' });
    expect(await client.pendingChanges()).toBe(1);
  });

  it('keeps the change when the server cannot take it', async () => {
    const s = server([{ ops: [create], resnapshot: ['customers'] }, {}], [{ id: 1, name: 'A', email: 'a@x', status: 'open' }]);
    const client = await open(s);
    await client.sync();
    await client.update('customers', { id: 1 }, { email: 'b@x' });
    s.hooks.pushStatus = 503;
    await expect(client.sync()).rejects.toMatchObject({ code: 'db_unavailable', temporary: true });
    expect(await client.pendingChanges()).toBe(1);
    delete s.hooks.pushStatus;
    await client.sync();
    expect(await client.pendingChanges()).toBe(0);
    expect(s.pushes.map((p) => p.batchId)).toHaveLength(1);
  });
});

describe('SyncClient: schema', () => {
  it('starts again from an empty schema when an operation does not fit', async () => {
    const s = server([{ ops: [create], resnapshot: ['customers'] }, { ops: [{ op: 'dropTable', table: 'nope' }], profile: { id: 'p', name: 'P', version: 2 } }, { ops: [create], resnapshot: ['customers'], profile: { id: 'p', name: 'P', version: 2 } }], [{ id: 1, name: 'A', email: null, status: null }]);
    const client = await open(s);
    await client.sync();
    const events: string[] = [];
    client.subscribe((e) => events.push(e.type));
    const report = await client.sync();
    expect(report.loaded).toEqual(['customers']);
    expect(client.schema.tables.map((t) => t.name)).toEqual(['customers']);
    // The second handshake of the run comes from a device with nothing.
    const handshakes = s.requests.filter((r) => r.path === '/sync/v1/handshake').map((r) => r.body as { schema: unknown; cursor: unknown });
    expect(handshakes.at(-1)).toMatchObject({ schema: null, cursor: null });
    expect(events).toEqual(['syncing', 'schema', 'schema', 'synced']);
  });

  it('keeps the hash of a table only after its snapshot is complete', async () => {
    const s = server([{ ops: [create], resnapshot: ['customers'] }, {}], [{ id: 1, name: 'A', email: null, status: null }]);
    const client = await open(s);
    await client.sync();
    await client.sync();
    const last = s.requests.filter((r) => r.path === '/sync/v1/handshake').at(-1)!.body;
    expect(last).toMatchObject({ schema: { profileId: 'p', version: 1 }, installationId: 'i', cursor: 10, tables: { customers: 'h1' } });
  });
});
