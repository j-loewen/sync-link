# sync-link

Offline-first database sync: a Docker-hosted server keeps a business database (shared with other
apps) in sync with small client libraries on mobile/desktop devices. Fastify + SQLite (Drizzle) for
the server's own config, React + Mantine admin SPA, npm workspaces `@sync-link/*`. The setup copies
`D:\Projects\docker\magpie`; look there for proven patterns (auth, sessions, CSRF, i18n tests).

## Commands

```sh
npm install                       # .npmrc sets ignore-scripts; native modules use prebuilt binaries
npm run dev                       # admin API :3000 + sync API :3001 (tsx watch) + Vite :5173 (proxies /api)
npm test                          # all tests (vitest, in-memory config DB, SQLite target DB)
TEST_DB=postgres TEST_DB_HOST=<host> npm test   # + PostgreSQL adapter tests, server sync tests on PostgreSQL
TEST_DB=mysql TEST_DB_HOST=<host> [TEST_DB_PORT=3307] npm test   # the same on MySQL (MariaDB on 3307)
TEST_DB=mssql TEST_DB_HOST=<host> npm test   # the same on SQL Server
TEST_DB=oracle TEST_DB_HOST=<host> npm test  # the same on Oracle (service FREEPDB1, a user per test)
                                  # (docker-compose.dev-dbs.yml --profile pg|mysql|mariadb|mssql|oracle on the Docker host; docs/development.md)
npm run typecheck                 # all workspaces; run before calling work done
npm run build                     # web + server bundle (apps/server/dist)
npm run db:generate -w @sync-link/server -- --name <what-changed>
npm run sample-db                 # creates apps/server/data/sample.db (samples/sample.sql)
npm run demo -- <command>         # demo client (clients/demo-cli): login <sync url> <user>, sync, watch, rows, ...
npm run build -w @sync-link/client-cordova   # the Cordova plugin's JavaScript (clients/cordova/plugin/www)
npm run test:dotnet               # builds the server, then dotnet test clients/dotnet (net8.0 + net48; .NET SDK 8+)
TEST_DB=mssql TEST_DB_HOST=<host> npm run test:dotnet   # + the .NET SqlServerStore
```

## Layout

```
apps/server/src/   index.ts (starts both listeners, or runs a cli.ts command), admin-app.ts (ADMIN_PORT:
                   web UI + /api), sync-app.ts (SYNC_PORT: /sync device protocol), config.ts (all env vars),
                   db/ (config DB), auth/ (passwords, sessions), plugins/, routes/, services/
                   (services/sync.ts = handshake, snapshot, pull; push.ts = applying device changes;
                   conflicts.ts = the manual conflict queue; user-source.ts = users imported from a query;
                   sync-log.ts = what devices did; maintenance.ts = hourly pruning; dashboard.ts), live/hub.ts (WebSocket notifications:
                   change poller, re-check of filters that depend on more than the row, admin events; routes call it after changes devices must hear about)
apps/server/test/  vitest; helpers.ts has makeApps() and a browser-like client(); fake-device.ts follows
                   the client contract in memory (sync-pull.test.ts compares it with the database)
apps/web/src/      admin SPA: pages/, api.ts, router.tsx, i18n.ts, locales/en.json
                   components/Fill.tsx = pages as high as the window with scrolling lists/tables (use it for long ones)
packages/protocol/ zod schemas + types of the device protocol and admin API (TS source, no build);
                   logical-types.ts = the database-neutral column types; schema.ts = device schema + ops;
                   sync-data.ts = handshake/snapshot/pull; sync-push.ts = push; sync-live.ts = WebSocket;
                   fixtures/*.json = conformance cases for client libraries (core tests check them)
packages/core/     pure sync logic shared by server and TS clients: column modes, template variables and
                   filter parsing, profile validation, publishing (buildPublishedSchema), schema diff/apply,
                   wire values (toWire/fromWire), merge (3-way per column, policies, value checks)
packages/dialects/ one adapter per target database type behind the `Dialect` interface (types.ts):
                   sqlite/, postgres/, mysql/ (MySQL + MariaDB), mssql/ (SQL Server), oracle/ (each: tracking.ts = change tracking, write.ts = write sessions for pushes).
                   test/targets.ts = a fresh sample database per test (samples/sample*.sql) and SQL "as
                   another application"; the server tests use it too (TEST_DB selects the database)
clients/core/      @sync-link/client-core: SyncClient (the client contract, storage-agnostic), ClientStore
                   interface (store.ts), httpTransport, live.ts (WebSocket with reconnects), MemoryStore;
                   clients/node-sqlite/: SqliteStore; clients/demo-cli/: the demo CLI (cli.ts runCli);
                   clients/cordova/: CordovaSqliteStore (cordova-sqlite-storage), plugin/ (plugin.xml; www/ is
                   built by `npm run build -w @sync-link/client-cordova`), test/fake-plugin.ts (the plugin's JS
                   on better-sqlite3).
                   apps/server/test/client-e2e.test.ts runs the client against the server (docs/clients.md)
clients/dotnet/    the client in C# (SyncLink.sln): src/SyncLink.Client (SyncClient, MemoryStore, DbStore = ADO.NET
                   base), src/SyncLink.Client.Sqlite, src/SyncLink.Client.SqlServer; tests/ (xUnit: fixtures, stores,
                   EndToEndTests against node apps/server/dist via ServerWorld.cs)
samples/           sample.sql: sample business database (`npm run sample-db` creates it)
.github/workflows/ ci.yml: typecheck, tests, build; the tests on every database server (docker-compose.dev-dbs.yml); .NET
```

## Rules

- **Two listeners, kept apart.** Admin routes live only on the admin app (`/api/*`), device routes
  only on the sync app (`/sync/*`). Tests check that each 404s on the other.
- **Every admin API route calls `requireAdmin(req)`** (`plugins/auth.ts`), except `/api/health` and
  the public `/api/auth/*` routes. Mutating requests need the `CSRF_HEADER` from `@sync-link/protocol`;
  the web app's `api.ts` and the tests' `client()` send it.
- **Admins and sync users are different things**: `admins` sign in to the web UI only; sync users
  sign in from devices on the sync port only (`POST /sync/v1/login` → device token).
- **Every device route except login calls `requireDevice(db, req)`** (`plugins/device-auth.ts`): it
  checks the bearer token, blocked devices and disabled users.
- **User variables are defined centrally** (`user_variables`); a user's `variables` JSON only holds
  values of defined variables, of the defined type (`services/variables.ts` enforces it).
- **The device protocol may only grow** (`packages/protocol`, `docs/protocol.md`): old clients meet
  new servers. Bump `PROTOCOL_VERSION` only for additions a client must know about.
- **Target-DB env vars have no prefix:** `DB_TYPE`, `DB_HOST`, `DB_FILE`, ... New env vars go in
  `config.ts`, `.env.example` and `docs/configuration.md`.
- **The target database belongs to other applications.** Adapters never change its settings
  (journal mode, ...), never create it, and only create or alter sync-link's own `_sl_*` objects.
  All vendor-specific SQL lives in `packages/dialects`; the server talks to the `Dialect` interface.
- **A broken target database never stops the server**: `TargetDb` (`apps/server/src/target/`) keeps
  the error as status, the web UI shows it, and it retries.
- **Triggers must never make another application's write fail, nor wait for sync-link.** SQLite: no
  conflict clauses in trigger bodies (an outer `INSERT OR IGNORE` would apply to them); origin goes
  through `_sl_state` inside sync-link's own transaction. PostgreSQL: triggers record changes unnumbered
  (no shared counter row: it would serialize writers and deadlock); sync-link numbers them in commit
  order (`assignVersions`, SKIP LOCKED) before reading; origin is a transaction-local `set_config`;
  trigger functions are SECURITY DEFINER. MySQL: triggers only append to a per-table log (auto-increment
  key); sync-link numbers committed log rows (READ COMMITTED) into the tracking table; origin is a user
  variable set for sync-link's transaction. SQL Server: one statement-level trigger appends keys to a per-table
  log (sequence default, not IDENTITY: the applications' @@IDENTITY stays theirs); sync-link numbers committed
  log rows (READPAST) into the tracking table; origin is SESSION_CONTEXT for sync-link's transaction; an
  application trigger that dooms the transaction makes the session rerun without that change (TransactionLost).
  Oracle: a compound trigger owned by sync-link's user (definer rights) appends keys to a per-table log
  (ORDER sequence); sync-link numbers committed log rows into the tracking table under a lock on `_sl_state`;
  origin is a row in the global temporary table `_sl_origin` (ON COMMIT DELETE ROWS); a trigger that does not
  compile is dropped at once (an invalid trigger would make every write to the table fail).
  The tracking tests of each dialect check this; keep them passing.
- **Versions follow visibility.** A device that read changes up to version n must never meet a
  change with a smaller version later (a long transaction committing after newer ones). Every
  dialect must guarantee it; the PostgreSQL tracking tests show how it is tested.
- **Change times are on sync-link's clock.** Triggers stamp changes with the database server's clock;
  adapters of database servers report them through `DbClock` (`packages/dialects/src/clock.ts`), which
  measures the offset, because LastWriteWins compares them with device times corrected to the server.
- **Filter variables (`{{user.x}}`) are always bound as parameters**, never concatenated into SQL:
  core's `parseFilter` splits a filter into SQL pieces + variables; dialects join them with placeholders.
- **A device must be able to continue after any interruption.** The server keeps no per-device progress;
  what makes a device load a table again is the table hash (`services/sync.ts`): anything that changes
  which rows or values a device holds must change the hash. Follow the client contract in docs/protocol.md.
  Filters that depend on more than the row (core's `dependsOnMoreThanRow`: subqueries, the time) are in the
  handshake's `verify`: devices compare their keys with the server's after pulling (`/check`, `/keys`).
  Recorded deletes are pruned only up to `_sl_meta.pruned_version`; a cursor below it means a full reload.
- **The client contract lives in three places**: `clients/core` (the real client), its C# port
  `clients/dotnet/src/SyncLink.Client` and `apps/server/test/fake-device.ts` (the server tests' device). A
  protocol change updates all three and docs/protocol.md; `client-e2e.test.ts` and the .NET `EndToEndTests`
  must keep passing with every store. Rules both clients check (value types, schema ops) go in
  `packages/protocol/fixtures`, which both test suites read.
- **A pushed change's result carries the row as the device must hold it**: whatever the server did
  (conflicts, read-only columns, defaults), the device converges without pulling its own changes.
  A batch is applied once (`_sl_batches`, same transaction); permissions always come from the latest
  profile version, names from the version the device pushed for.
- **Soft delete is a property of published tables** (`PublishedTable.softDelete`, resolved by core's `resolveSoftDelete`
  from the database's setting and the table's own, whatever the direction). Marked rows do not exist for devices:
  read rows with `filterFor` (its `without`), and in pushes look rows up with `Applier.find`.
- **Client code stays small and browser-safe.** `protocol`, `core`, `client-core` are `sideEffects: false`: no
  import side effects; constants a client needs at run time go in `protocol/src/constants.ts` (no zod), or the
  Cordova bundle pulls in every schema (its test checks the size). No Node APIs in client-core.
- **Published profile versions are immutable.** Devices move between versions by `diffSchemas` ops;
  a change to the diff or op set needs a fixture case in `packages/protocol/fixtures/schema-ops.json`.
- **Don't add dependencies that need install scripts or a native build** (`.npmrc` and the Dockerfile
  disable them). `better-sqlite3` is an alias of `better-sqlite3-multiple-ciphers` for its prebuilt binaries.
- **Schema changes of the config DB need a migration** (`db:generate`); check the generated SQL.
- **All UI text goes through `t()`** with keys in `apps/web/src/locales/en.json`.
- TypeScript is strict with `noUncheckedIndexedAccess` and `verbatimModuleSyntax` (use `import type`).
- Line endings are LF; the code is built and run on Linux.

## Environment notes

- Development happens on Windows; **Docker runs on a separate Linux machine** (no docker CLI here).
  Build and run the image there; test databases for other dialects run there too (`docker-compose.dev-dbs.yml`; tests reach them with `TEST_DB_HOST`).
- Dev data lives in `apps/server/data/` (git-ignored).
- Stopping `npm run dev` can leave node processes holding :3000/:3001/:5173 — check with `netstat -ano`.
