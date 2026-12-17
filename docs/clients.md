# Client libraries

A client library keeps a local database on a device in sync with the server, following the
[device protocol](protocol.md). The app reads its local tables and writes through the library, which
records each change in an **outbox** and sends it with the next sync. Everything works offline;
`sync()` catches up whenever the server is reachable.

| Package | What it is |
|---|---|
| `@sync-link/client-core` (`clients/core`) | The client in TypeScript, independent of the local database: `SyncClient`, the `ClientStore` interface, an HTTP transport, and `MemoryStore` (in memory; for tests and as the reference for new stores). |
| `@sync-link/client-node-sqlite` (`clients/node-sqlite`) | `SqliteStore`: the local database is a SQLite file (Node, Electron), through `better-sqlite3`. |
| `@sync-link/client-cordova` (`clients/cordova`) | `CordovaSqliteStore`: the local database is SQLite through the Cordova plugin cordova-sqlite-storage; and a Cordova plugin with everything in one file (`window.syncLink`) ([below](#cordova)). |
| `@sync-link/demo-cli` (`clients/demo-cli`) | A command-line app on top of both, to try sync-link ([below](#demo-cli)). |
| `SyncLink.Client` (`clients/dotnet`) | The client in C# for .NET (netstandard2.0 and net8.0), with `MemoryStore`; `SyncLink.Client.Sqlite` (`SqliteStore`, Microsoft.Data.Sqlite) and `SyncLink.Client.SqlServer` (`SqlServerStore`, any SQL Server by connection string) ([below](#net)). |

## Using the TypeScript client

```ts
import { SyncClient, httpTransport } from '@sync-link/client-core';
import { SqliteStore } from '@sync-link/client-node-sqlite';

const store = new SqliteStore('field-service.db');
const client = await SyncClient.open({
  store,
  transport: httpTransport('https://sync.example.com'), // the sync port (container port 3001)
  deviceName: "Anna's tablet",
  platform: 'windows',
  clientVersion: '1.0.0',
});

if (!(await client.account())) await client.login('anna', password);
await client.sync();

// Read: ordinary tables with the device names of the profile.
const customers = store.db.prepare('SELECT * FROM customers ORDER BY name').all();

// Write through the client: the local table and the outbox change in one transaction.
const customer = await client.insert('customers', { name: 'Corner Shop', region_id: 1 }); // id: -1 for now
await client.update('customers', { id: 1 }, { email: 'office@bakery.example' });
await client.delete('work_orders', { id: '6f1c2a7e-…' });
await client.sync(); // the customer gets its final key; references to it (foreignKeys) follow
```

- **Values** are wire values (protocol.md, "Values"): `decimal` and big `int64` as strings, `bool` as
  `true`/`false`, `binary` as base64. In SQLite, `bool` is stored as 0/1, `binary` as BLOB,
  `decimal`, `date`, `datetime` and `time` (`08:30:00`) as text.
- **Local writes are checked before anything is stored** (`LocalWriteError`, `code`): tables and
  columns that only come from the server (`not_writable`), key changes (`key_change`: delete and
  insert instead), types and NULL (`invalid_value`), `required` columns, `row_exists`, `row_missing`.
- **Temporary keys:** in tables whose key the server assigns (`serverAssignedKey`), leave the key out
  of `insert`: the row gets -1, -2, ... (never used twice). After the sync it has its final key,
  and so do columns of other tables that refer to it.
- **Don't write synchronized tables with SQL**: such changes are not sent and are overwritten.
  Tables of the app's own may live in the same file (not starting with `_sl_`).
- Tables of direction `clientToServer` keep the rows inserted on the device; the server sends none.

### sync()

One run: handshake, push the outbox, apply schema changes, load the tables the server lists, pull.
Every step that stores something is one local transaction, so a killed app or a lost connection
loses nothing: the next `sync()` continues. A batch whose answer was lost is sent again with the
same id and applied once.

While a run is going on, further `sync()` calls wait for it and share one more run after it.
`sync()` resolves to a report: `pushed`, `outcomes` (conflicts and refused changes, with the server's
reason), `loaded` tables, `pulled` changes, `changedTables`, `profile`, `reset`.

Failures reject with a `SyncError`:

| `code` / property | Meaning | What the app does |
|---|---|---|
| `offline`, `temporary` | Server or its database not reachable | Try again later; nothing is lost |
| `invalid_token`, `signedOut` | The admin revoked the device (or it signed in elsewhere) | Ask the user to sign in again (`login`); unsent changes stay |
| `device_blocked`, `user_disabled`, `stopped` | The admin stopped the device or user | Tell the user; syncing again does not help |
| `not_signed_in` | No token yet | `login()` |
| `pending_changes` (from `login`) | Another user signs in while the last one's changes are unsent | Sign in as the last user and sync first |

A different user signing in gets an empty device: the last user's tables are dropped.

`client.subscribe(listener)` reports `syncing`, `synced` (with the report), `error`, `schema`
(the tables changed: refresh views) and `live` (the state of the live connection).

### Live notifications

```ts
import { liveSocket } from '@sync-link/client-core';
client.startLive(liveSocket('https://sync.example.com')); // the global WebSocket (browsers, Node 22+)
```

The client keeps a WebSocket to the server open and syncs after connecting and whenever the
server says rows or the profile changed. It reconnects with backoff (1 s doubling to 60 s, with
jitter) and pings every 25 s to notice a dead connection (`LiveOptions` changes these). It stops
for good, with an `error` event, when the device is signed out (`invalid_token`), blocked
(`device_blocked`, `user_disabled`) or opened a second connection (`replaced`); `login()` starts it
again. `live` events: `connecting`, `online`, `offline` (waiting to reconnect), `stopped`.
`stopLive()` ends it; `close()` too. Without live, call `sync()` on a timer and when the app starts.

## Demo CLI

A small app to try sync-link from a terminal, e.g. on Windows against the server on the Docker host.
Its data is a SQLite file (`--db`, default `sync-demo.db`) that any SQLite tool can open.

```sh
npm run demo -- login http://192.168.1.10:8091 anna   # the sync port; asks for the password
npm run demo -- sync
npm run demo -- tables
npm run demo -- rows customers
npm run demo -- insert customers "name=Corner Shop" region_id=1
npm run demo -- update customers id=2 email=office@garage.example
npm run demo -- delete orders id=6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11
npm run demo -- sync          # sends the changes; the new customer gets its final key
npm run demo -- watch         # stays connected and syncs when the server says so (Ctrl+C)
npm run demo -- sql "SELECT o.id, c.name FROM orders o JOIN customers c ON c.id = o.customer_id"
npm run demo -- status
```

Values are JSON where they parse (`42`, `true`, `null`, `"007"`), else text. Keys: `id=1`, or
`a=1,b=2` for keys of several columns. Two devices: two `--db` files. Refused local changes and the
server's conflicts are printed with their reason.

## Cordova

`@sync-link/client-cordova` (`clients/cordova`) is the same client with `CordovaSqliteStore`: the
local database is SQLite through the plugin
[cordova-sqlite-storage](https://github.com/storesafe/cordova-sqlite-storage) (Android, iOS, browser).

**As a plugin** (apps without a bundler): build its JavaScript, then add it to the app. It brings
cordova-sqlite-storage along.

```sh
npm run build -w @sync-link/client-cordova      # clients/cordova/plugin/www/sync-link.js
cordova plugin add /path/to/sync-link/clients/cordova/plugin
```

```js
document.addEventListener('deviceready', async () => {
  const { SyncClient, CordovaSqliteStore, httpTransport, liveSocket } = window.syncLink;
  const store = await CordovaSqliteStore.open({ name: 'sync.db', location: 'default' });
  const client = await SyncClient.open({ store, transport: httpTransport(SYNC_URL), deviceName: 'Anna\'s phone', platform: 'android' });
  if (!(await client.account())) await client.login('anna', password);
  client.startLive(liveSocket(SYNC_URL));
  document.addEventListener('resume', () => client.sync().catch(() => {}));  // the WebView sleeps in the background

  const customers = await store.query('SELECT * FROM customers WHERE region_id = ? ORDER BY name', [1]);
  await client.insert('customers', { name: 'Corner Shop', region_id: 1 });
});
```

**With a bundler** (webpack, Vite, ...): import `SyncClient`, `httpTransport` and `liveSocket` from
`@sync-link/client-core` and `CordovaSqliteStore` from `@sync-link/client-cordova`, and add the plugin
cordova-sqlite-storage to the app yourself. `CordovaSqliteStore.open(db)` also takes a database the
app opened.

- **Read with `store.query(sql, params)`**, write tables of the app's own with `store.execute(...)`.
  Both wait while a sync step runs. The plugin commits its transactions as soon as a callback
  returns, which does not fit async code, so the store opens and ends its own transactions and runs
  them one after the other. Don't use `db.transaction()` on the same database: its `BEGIN` fails
  while a sync step runs.
- **Values** as in SQLite on Node, except `binary`: stored as base64 text (the plugin cannot pass
  BLOBs on every platform). Big `int64` values stay exact (read as text).
- **Network:** the page's origin (`https://localhost` on Android, `app://localhost` on iOS) differs
  from the server's, so the sync port answers CORS (`SYNC_CORS_ORIGINS`, any origin by default).
  The app's Content-Security-Policy must allow the sync URL in `connect-src`, both `https:` and
  `wss:` (live). Use HTTPS for the sync URL; a test server over plain `http` also needs the app to
  allow cleartext traffic to it (Android's network security config, iOS's App Transport Security).
- Keep the plugin's default SQLite on Android (`androidDatabaseProvider: 'system'` may be too old to
  drop or rename columns).
- Every statement is one call to the native side, so loading tens of thousands of rows takes
  seconds on a phone.

## .NET

`clients/dotnet` is the same client in C#: `SyncLink.Client` (netstandard2.0 and net8.0, so .NET
Framework 4.6.2+, .NET 6+, MAUI, Xamarin) and two stores, each its own library. Build them with
`dotnet build clients/dotnet/SyncLink.sln` and reference the projects (or `dotnet pack` them).

| Library | Store | Local database |
|---|---|---|
| `SyncLink.Client` | `MemoryStore` | none (tests) |
| `SyncLink.Client.Sqlite` | `SqliteStore` | a SQLite file, through Microsoft.Data.Sqlite |
| `SyncLink.Client.SqlServer` | `SqlServerStore` | any SQL Server 2016+ (LocalDB, Express, a server), by connection string |

```csharp
using SyncLink.Client;
using SyncLink.Client.Sqlite;

var store = new SqliteStore("Data Source=sync.db");
// or: new SqlServerStore("Server=(localdb)\\MSSQLLocalDB;Database=FieldApp;Integrated Security=true", schema: "sync")
var client = await SyncClient.OpenAsync(new SyncClientOptions
{
    Store = store,
    Transport = new HttpTransport("https://sync.example.com"),
    DeviceName = Environment.MachineName,
    Platform = "windows",
});
if (await client.AccountAsync() == null) await client.LoginAsync("anna", password);
client.StartLive("https://sync.example.com");
using var subscription = client.Subscribe(e =>
{
    if (e is SyncedEvent synced && synced.Report.ChangedTables.Count > 0) { /* refresh, on the UI thread */ }
});

var names = await store.UseConnectionAsync(async connection => { /* SELECT name FROM customers ... */ });
var row = await client.InsertAsync("customers", new { name = "Corner Shop", region_id = 1 });   // row["id"] is -1 until sent
await client.UpdateAsync("work_orders", new { id = orderId }, new { status = "done", updated_at = DateTime.Now });
var report = await client.SyncAsync();
```

- The API follows the TypeScript client, with `Async` names: `LoginAsync`, `SyncAsync`, `InsertAsync`,
  `UpdateAsync`, `DeleteAsync`, `GetAsync`, `RowsAsync`, `PendingChangesAsync`, `StartLive`/`StopLive`,
  `Subscribe` (returns an `IDisposable`). Errors are `SyncException` (`Code`, `SignedOut`, `Stopped`,
  `Temporary`) and `LocalWriteException` (a write the device may not make, refused before anything is stored).
- **Values in:** anonymous objects or dictionaries, with .NET types: `Guid`, `DateTime`, `DateTimeOffset`,
  `DateOnly`, `TimeSpan`, `TimeOnly`, `decimal`, `byte[]`, numbers, enums (as numbers). **Values out:** a `WireRow` of wire values
  (string, long, double, bool, null); `row.Get<Guid>("id")`, `row.Get<decimal>("price")` or
  `row.Get<DateTime>("scheduled_on")` convert them.
- **Reading tables:** they are ordinary tables with the device names. Query them through
  `store.UseConnectionAsync(...)`, which waits while a sync step runs, or with a connection of your own
  (SQLite: the store switches a file to WAL, so readers do not wait; SQL Server: reads wait for the locks of
  a sync step, which are short).
- **SQL Server types:** string(n) `nvarchar(n)`, int32 `int`, int64 `bigint`, float `float`, bool `bit`,
  decimal(p,s) `decimal(p,s)` (without a precision: `nvarchar(100)`), date `date`, guid `uniqueidentifier`,
  binary `varbinary`; datetime is `nvarchar(40)` with the text the server sent (exact, offset kept), time `nvarchar(20)`
  (`08:30:00`, so it sorts and compares as text). The
  tables go into `schema` (`dbo` by default; created when missing). Decimals come back in canonical
  form (`24.9` for 24.90); the server compares decimals by value.
- **SQLite types:** as in the Node store (INTEGER, REAL, BLOB, TEXT).
- Events are raised on the thread the sync runs on (a thread-pool thread): move to the UI thread yourself.
  The library uses `ConfigureAwait(false)` throughout, so a UI thread that waits for it does not deadlock.
- Other databases: subclass `DbStore` (`SyncLink.Client.Data`, ADO.NET: quoting, types, upsert, renames),
  or implement `IClientStore` like `MemoryStore`.

## What the client stores

| Where | What |
|---|---|
| Synchronized tables | The device's rows, named as in the profile. Every column but the key allows NULL. |
| `_sl_meta` | Device id, device token, user, schema version, cursor, table hashes, the batch being sent, the next temporary key |
| `_sl_outbox` | Local changes in order: `seq`, the batch they are being sent in, table, row id, the change (JSON) |

## Writing a store for another database

Implement `ClientStore` (`clients/core/src/store.ts`): a transaction, key-value meta, the outbox,
row reads and writes by key, and one method that applies a schema operation to real tables.
`MemoryStore` is the simplest complete example; `SqliteStore` shows type mapping and table
rebuilds; `CordovaSqliteStore` a database whose driver is asynchronous and has no transactions to
hold across `await`. The sync logic (bases, unsent columns, temporary keys) stays in `SyncClient`.

## Testing

- `clients/core/test`: the client against a scripted server (bases, folding into unsent inserts,
  schema operations that do not fit).
- `clients/node-sqlite/test`: types and schema operations on real SQLite tables.
- `clients/cordova/test`: the same with cordova-sqlite-storage's own JavaScript on a fake native side
  (`fake-plugin.ts`: SQLite in memory, asynchronous answers, integers as JavaScript numbers like the
  real one); transactions one after the other with the app's reads in between; the built plugin file.
- `apps/server/test/client-e2e.test.ts`: the client against the real server over a network that
  loses requests and responses, once with each store: offline edits, temporary keys, conflicts,
  interrupted loads, a new profile version with renames, a revoked token, another user; live
  notifications over a real WebSocket (reconnect, sync on announcements, blocked, revoked); the demo CLI.

- `clients/dotnet/tests` (`npm run test:dotnet`: builds the server, then `dotnet test` on net8.0 and
  net48): the shared fixtures (`schema-ops.json`, `wire-values.json`), every store with every type and
  schema operation, and the end-to-end cases above against the real server (`node apps/server/dist` on
  free ports with a fresh SQLite sample database), with each store. `TEST_DB=mssql TEST_DB_HOST=<host>`
  adds `SqlServerStore` (one database `sl_dotnet_*` per run; a later run drops those older than an hour).

A client library in another language follows [protocol.md](protocol.md) and is checked against
`packages/protocol/fixtures/*.json` (`wire-values.json`: which values fit each logical type).
