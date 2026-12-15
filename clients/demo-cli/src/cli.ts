import os from 'node:os';
import { parseArgs } from 'node:util';
import { httpTransport, LocalWriteError, liveSocket, SyncClient, SyncError, type SyncReport, type Transport } from '@sync-link/client-core';
import { SqliteStore } from '@sync-link/client-node-sqlite';
import type { WireRow, WireValue } from '@sync-link/protocol';

export const USAGE = `sync-link demo client: a local SQLite database kept in sync with a sync-link server.

Usage: npm run demo -- [--db <file>] <command> ...

  login <url> <username>     sign in (url: the sync port, e.g. http://192.168.1.10:8091);
                             --password <pw> or asked; --name <device name>
  logout                     sign out (local data and unsent changes stay)
  status                     account, profile version, unsent changes
  sync                       send local changes, get the server's
  watch                      stay connected: sync whenever the server says so (Ctrl+C ends)
  tables                     the synchronized tables with their row counts
  rows <table> [--limit n]   the rows of a table
  insert <table> col=value ...         a new row (leave a server-assigned key out)
  update <table> <key> col=value ...   change columns of a row; key: id=1 or a=1,b=2
  delete <table> <key>                 delete a row
  sql "<select ...>"         any read-only query on the local database

Values: JSON where it parses (42, true, null, "007"), else text. Default --db: sync-demo.db`;

/** Where the demo writes; tests collect it. */
export interface Io {
  out(line: string): void;
  /** Asks for the password when --password is missing. */
  password(prompt: string): Promise<string>;
  /** Waits until the user ends `watch` (Ctrl+C). */
  untilInterrupted(): Promise<void>;
}

const SETTINGS = 'demo_settings';

/** Runs one command; returns the exit code. `transport` replaces HTTP (tests). */
export async function runCli(argv: string[], io: Io, transport?: Transport): Promise<number> {
  let args: ReturnType<typeof parse>;
  try {
    args = parse(argv);
  } catch (err) {
    io.out(`${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const [command, ...rest] = args.positionals;
  if (!command || args.values.help) {
    io.out(USAGE);
    return command ? 0 : 2;
  }

  const store = new SqliteStore(args.values.db ?? 'sync-demo.db');
  // The demo's own table in the same file: allowed, as long as it does not start with _sl_.
  store.db.exec(`CREATE TABLE IF NOT EXISTS ${SETTINGS} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  const setting = (key: string) => (store.db.prepare(`SELECT value FROM ${SETTINGS} WHERE key = ?`).pluck().get(key) as string | undefined) ?? null;
  const url = command === 'login' ? (rest[0] ?? '') : setting('url');
  const deviceName = args.values.name ?? setting('deviceName') ?? `${os.hostname()} (demo)`;

  const client = await SyncClient.open({
    store,
    transport: transport ?? httpTransport(url ?? 'http://not-signed-in.invalid'),
    deviceName,
    platform: `${process.platform} demo`,
    clientVersion: '0.1.0',
  });
  try {
    switch (command) {
      case 'login': {
        const [, username] = rest;
        if (!url || !username) throw new UsageError('login <url> <username>');
        const password = args.values.password ?? (await io.password(`Password for ${username}: `));
        const account = await client.login(username, password);
        const save = store.db.prepare(`INSERT INTO ${SETTINGS} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
        save.run('url', url);
        save.run('deviceName', deviceName);
        io.out(`Signed in as ${account.user.displayName || account.user.username}; this device is "${account.device.name}". Next: sync`);
        return 0;
      }
      case 'logout':
        await client.logout();
        io.out('Signed out. Local data and unsent changes stay.');
        return 0;
      case 'status': {
        const account = await client.account();
        const meta = (key: string) => store.db.prepare('SELECT value FROM _sl_meta WHERE key = ?').pluck().get(key) as string | undefined;
        const ref = meta('ref');
        io.out(
          [
            `Server:         ${url ?? '(none)'}`,
            `Signed in:      ${account ? `${account.user.username} on "${account.device.name}"` : 'no'}`,
            `Profile:        ${ref ? `version ${(JSON.parse(ref) as { version: number }).version}` : 'none yet'}`,
            `Tables:         ${client.schema.tables.map((t) => t.name).join(', ') || 'none yet'}`,
            `Unsent changes: ${await client.pendingChanges()}`,
            `Last sync:      ${meta('lastSync') ? (JSON.parse(meta('lastSync')!) as string) : 'never'}`,
          ].join('\n'),
        );
        return 0;
      }
      case 'sync':
        io.out(describe(await client.sync()));
        return 0;
      case 'watch': {
        client.subscribe((e) => {
          const at = new Date().toLocaleTimeString();
          if (e.type === 'live') io.out(`${at}  live: ${e.state}`);
          else if (e.type === 'synced') io.out(`${at}  ${describe(e.report)}`);
          else if (e.type === 'error') io.out(`${at}  error (${e.error.code}): ${e.error.message}`);
        });
        client.startLive(liveSocket(url ?? ''));
        await io.untilInterrupted();
        return 0;
      }
      case 'tables': {
        if (client.schema.tables.length === 0) io.out('No tables yet: sync first.');
        for (const t of client.schema.tables) {
          const count = store.db.prepare(`SELECT count(*) FROM "${t.name}"`).pluck().get() as number;
          const writable = t.direction === 'serverToClient' ? 'read-only' : t.direction === 'clientToServer' ? 'device → server' : 'two-way';
          io.out(`${t.name.padEnd(24)} ${String(count).padStart(6)} rows  ${writable}  key: ${t.primaryKey.join(', ')}`);
        }
        return 0;
      }
      case 'rows': {
        const [table] = rest;
        if (!table) throw new UsageError('rows <table>');
        if (!client.schema.tables.some((t) => t.name === table)) throw new UsageError(`No table ${table}: see "tables"`);
        const rows = await client.rows(table);
        printRows(io, rows.slice(0, Number(args.values.limit ?? 50)));
        if (rows.length > Number(args.values.limit ?? 50)) io.out(`… ${rows.length} rows in all (--limit)`);
        return 0;
      }
      case 'insert': {
        const [table, ...pairs] = rest;
        if (!table || pairs.length === 0) throw new UsageError('insert <table> col=value ...');
        const row = await client.insert(table, values(pairs));
        io.out(`Inserted (not sent yet): ${JSON.stringify(row)}`);
        return 0;
      }
      case 'update': {
        const [table, key, ...pairs] = rest;
        if (!table || !key || pairs.length === 0) throw new UsageError('update <table> <key> col=value ...');
        const row = await client.update(table, values(key.split(',')), values(pairs));
        io.out(`Updated (not sent yet): ${JSON.stringify(row)}`);
        return 0;
      }
      case 'delete': {
        const [table, key] = rest;
        if (!table || !key) throw new UsageError('delete <table> <key>');
        await client.delete(table, values(key.split(',')));
        io.out('Deleted (not sent yet).');
        return 0;
      }
      case 'sql': {
        const statement = store.db.prepare(rest.join(' '));
        if (!statement.reader) throw new UsageError('sql: only queries that read (write through insert, update, delete)');
        printRows(io, statement.all() as WireRow[]);
        return 0;
      }
      default:
        throw new UsageError(`Unknown command ${command}`);
    }
  } catch (err) {
    if (err instanceof UsageError) io.out(`${err.message}\n\n${USAGE}`);
    else if (err instanceof SyncError || err instanceof LocalWriteError) io.out(`Error (${err.code}): ${err.message}`);
    else io.out(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    await client.close();
  }
}

class UsageError extends Error {}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      password: { type: 'string' },
      name: { type: 'string' },
      limit: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
}

/** col=value pairs; values are JSON where they parse. */
function values(pairs: string[]): WireRow {
  const row: WireRow = {};
  for (const pair of pairs) {
    const i = pair.indexOf('=');
    if (i < 1) throw new UsageError(`Not col=value: ${pair}`);
    const text = pair.slice(i + 1);
    let value: WireValue = text;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed === null || ['string', 'number', 'boolean'].includes(typeof parsed)) value = parsed as WireValue;
    } catch {
      // Text.
    }
    row[pair.slice(0, i)] = value;
  }
  return row;
}

function describe(r: SyncReport): string {
  const parts = [
    r.profile ? `${r.profile.name} v${r.profile.version}` : 'no profile assigned',
    ...(r.reset ? ['tables built again'] : []),
    `sent ${r.pushed}`,
    ...(r.loaded.length > 0 ? [`loaded ${r.loaded.join(', ')}`] : []),
    `pulled ${r.pulled}`,
  ];
  const outcomes = r.outcomes.map((o) => {
    const what = `${o.op} ${o.table} ${JSON.stringify(o.key)}`;
    if (o.status === 'rejected') return `  refused: ${what}: ${o.reason}${o.message ? ` (${o.message})` : ''}`;
    return `  conflict: ${what}: ${(o.conflicts ?? []).map((c) => `${c.column ?? 'row'} → ${c.winner}`).join(', ')}`;
  });
  return [`Synced: ${parts.join(' · ')}`, ...outcomes].join('\n');
}

function printRows(io: Io, rows: WireRow[]) {
  if (rows.length === 0) {
    io.out('(no rows)');
    return;
  }
  const columns = Object.keys(rows[0]!);
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? '' : typeof v === 'object' ? '<binary>' : String(v);
    return s.length > 40 ? `${s.slice(0, 39)}…` : s;
  };
  const widths = columns.map((c) => Math.max(c.length, ...rows.map((r) => cell(r[c]).length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd();
  io.out(line(columns));
  io.out(line(widths.map((w) => '-'.repeat(w))));
  for (const r of rows) io.out(line(columns.map((c) => cell(r[c]))));
}
