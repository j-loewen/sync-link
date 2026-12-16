# sync-link — design and roadmap

## Context
Mobile/desktop apps need to work with server data offline. A Docker-hosted **sync server** connects to a
business database (MSSQL, MySQL, MariaDB, PostgreSQL, SQLite, Oracle; more later) that **other applications
also write to directly**. It delivers a filtered subset of that data plus the matching DB structure to client
libraries, takes their offline changes back, and resolves conflicts. An admin web UI configures what each
user/device gets. Client libraries (one per platform + local DB type) come **last**; the server comes first,
in small milestones.

Decisions so far:
- **Server and admin UI:** Node/TypeScript, built the same way as `D:\Projects\docker\magpie` (npm workspaces, Fastify,
  Drizzle + SQLite for its own config, React 19 + Mantine + TanStack Router/Query + i18next, zod schemas in
  a shared package, vitest, esbuild bundle, `node:24-alpine` image, entrypoint drops to the `node` user).
- **Server DB:** shared with other apps, so changes are captured by **triggers and tracking tables** that
  sync-link installs.
- **Conflicts:** column-level 3-way merge. A policy per table settles real conflicts: ServerWins / ClientWins /
  LastWriteWins / Manual (Manual conflicts go to an admin queue in the UI).
- **Environment:** development happens on Windows (`npm run dev`, vitest). Docker runs on a **separate Linux
  machine**. The image is built and run there (`git pull` + `docker compose up -d --build`). The test DB
  containers (`docker-compose.dev-dbs.yml`) also run there. The dev server and tests on Windows reach them through
  `DB_HOST=<linux host>`, so the Windows PC doesn't need Docker at all.
- **DB support grows one dialect at a time.** Start with **SQLite**, the easiest one: a file DB with no server, so
  the dev loop on Windows is quick. Once the whole sync works end-to-end, add PostgreSQL → MySQL/MariaDB →
  MSSQL → Oracle, one at a time.

## Architecture

```
sync-link/
  apps/server/        Fastify; TWO listeners: ADMIN_PORT 3000 (web UI + /api admin), SYNC_PORT 3001 (/sync device API + WebSocket)
                      src/config.ts (all env), db/ (own config DB, Drizzle), routes/admin/*, routes/sync/*,
                      services/ (profiles, schema-versions, users, devices, tracking, pull, push, conflicts)
  apps/web/           React + Mantine admin SPA (same setup as magpie/apps/web)
  packages/protocol/  zod schemas + types for the sync wire protocol and logical schema; fixtures/*.json
                      = conformance test vectors (merge cases, schema diffs) reused later by .NET clients
                      (same idea as magpie's clients/address-cases.json)
  packages/core/      pure TS sync logic shared by server and TS clients: 3-way merge, schema diff -> ops,
                      logical type model, filter-variable binding
  packages/dialects/  one adapter per DB behind a single `Dialect` interface: introspect, type mapping,
                      trigger/tracking DDL, upsert, paging, session "origin" tagging. Starts with sqlite only;
                      postgres, mysql/mariadb, mssql and oracle are added later as separate folders
  clients/            (last milestones) client-core-ts, client-node-sqlite, cordova-sqlite, dotnet/*
  docker/, Dockerfile, docker-compose.yml, docker-compose.dev-dbs.yml (profiles: mssql, mysql, mariadb, pg, oracle)
  docs/               protocol.md (language-neutral spec), configuration.md, administration.md, development.md
```

Driver choice: all pure JS or prebuilt, with no install scripts (magpie rule): `better-sqlite3` first. Later, as each
dialect is added: `pg`, `mysql2` (MySQL + MariaDB), `mssql` (tedious), `oracledb` in **thin mode**.

**Target DB config (compose env):** `DB_TYPE` (`sqlite` for now), `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`,
`DB_PASSWORD` or `DB_URL`, `DB_FILE` (SQLite), `DB_META_SCHEMA` (where the `_sl_*` objects go, for DBs that
have schemas). The ports are `ADMIN_PORT` and `SYNC_PORT`. The server's own config (admins, users, devices, profiles,
schema versions, conflicts, logs) lives in `/data/config.db` (SQLite).

### Data model (config DB)
admins · sync_users (local or external, `variables` JSON) · devices (user, token hash, schema_version,
last_seen, blocked) · profiles (draft JSON) · profile_versions (immutable published logical schema + filters)
· profile_assignments (user → profile) · conflicts (manual queue) · sync_log.

### Objects in the target DB (prefix `_sl_`, kept in a separate schema where the DB supports one)
- `_sl_version` — global monotonically increasing change counter.
- `_sl_track_<table>` — PK cols, `version`, `deleted`, `origin_device`, `changed_at`. It's kept up to date by
  AFTER INSERT/UPDATE/DELETE triggers. A per-dialect session tag sets the origin: MSSQL `SESSION_CONTEXT`,
  PG `set_config`, MySQL `@var`, Oracle `DBMS_SESSION`/client_identifier, SQLite temp table.
- `_sl_applied_batches` — idempotency keys, written **in the same transaction** as the pushed changes, so each
  change takes effect exactly once.
- Install and uninstall go through the UI; the UI also shows the tracking status for each table.

### Sync profile (designed in the web UI)
- Tables → columns (a subset) → client table and column names → logical types (string(n), int32, int64,
  decimal(p,s), bool, date, datetime, guid, binary, float, text).
- Each table has a direction (Server→Client, Client→Server, TwoWay), a conflict policy and a row filter.
- **Each column has a sync mode** that can override the table's direction, to prevent conflicts before they happen:
  - `inherit` (the default) follows the table.
  - `readOnly` is Server→Client only. Clients may not change the column, for example a price or a status set by the ERP.
  - `clientOwned` is Client→Server only. The server never overwrites it on the device, for example a field-entered note.
  - `twoWay`.

  A column can't be more open than its table. For example, a `twoWay` column in a Server→Client table is refused.
  A column can also override the table's conflict policy.

  The client library gets the modes with the schema and refuses local writes to `readOnly` columns. The server
  enforces them too: a pushed value for a `readOnly` column is ignored, and the current server value is sent back.
  So changes to `readOnly` and `clientOwned` columns can never conflict.
- The row filter is a SQL WHERE clause with variables such as `{{user.id}}`, `{{user.region}}` or `{{device.id}}`. The variables are always
  **bound as parameters**, never pasted into the SQL. Subqueries are allowed for related tables.
- For server-only columns on client inserts, the admin sets a default (for example `created_by = {{user.id}}`).
  The designer validates the profile: a NOT NULL column without a default must be synced or given a default.
- **Publish** freezes a version, and the server diffs two versions into ops: createTable, addColumn, dropColumn,
  alterColumn (the client rebuilds the table), createIndex, dropTable. Ops that need data (a new table or a new column) mark that
  table for re-snapshot.
- Schema-drift check: a source column that was dropped or changed on the server marks the profile invalid in the UI.
- Preview: "rows user X would get" runs the filter with that user's variables.

### Sync protocol (HTTP + JSON on SYNC_PORT; WebSocket only to notify)
1. **Auth:** `POST /sync/login` (user, password, deviceId, deviceName) returns a device token. The admin can block or revoke devices.
2. **Handshake:** the client sends its schema version, pull cursor and clock. The server replies with the schema ops from the
   client's version to the current one, the tables to re-snapshot, and its clock (used to correct the clock offset for LastWriteWins).
3. **Push first:** the client outbox is sent in batches `{batchId, changes[{table, pk, op, newValues, baseValues, changedAt}]}`.
   The server applies a batch in one target-DB transaction:
   - It checks the table direction, the column sync modes and the filter.
   - It runs a 3-way merge for each column: if the server value equals the base value, the client value is applied. If both sides changed it to different values, the policy of the column (or of the table) decides.
   - The reply has a result for each change (applied | merged | resolved | conflict-queued | rejected), plus ID mappings
     for identity PKs. The client then rewrites those IDs locally, including in FK columns.
   - A retried batchId returns the stored result.
4. **Pull:** a page of changes after the cursor (`version > cursor`), with the filter applied. A row that changed but
   no longer matches the filter is sent as a delete. Each page carries its cursor, and the client commits the
   page and the cursor in one local transaction, so an interrupted pull resumes cleanly. The server does not send back a device's own
   changes unless the server changed them afterwards.
5. **Snapshot:** paged by PK at a fixed version. After a re-snapshot, the client deletes rows that weren't in the snapshot.
   A change to a filter or a user variable triggers a re-snapshot of the affected tables.
6. **Live:** the server polls `_sl_version` (cheap) every N seconds and sends "changes available" to connected
   devices over the WebSocket. The client then runs steps 3–4. Without a connection, the client syncs on reconnect.

`docs/protocol.md` + `packages/protocol` are the contract; it may only grow (versioned) because old clients will meet new servers.

### Users
- **Admin:** the first account registered after setup becomes "admin" and registration closes. Reuse magpie's
  `auth/password.ts` (argon2) and `auth/sessions.ts`, its cookie and CSRF pattern, and its `AuthPages.tsx`.
- **Sync users:** local users (created and edited in the UI, with custom variables), or an **external source**. For an external source,
  the admin configures a query on the target DB that returns login, password hash (format: bcrypt / argon2 / sha256)
  and variable columns. A user can have many devices.

## Milestones (each one ends runnable and tested)
1. ✅ **Skeleton:** the monorepo as above, two Fastify listeners, `/api/health` and `/sync/health`, Dockerfile and
   compose (two ports, `/data` volume), `npm run dev`, typecheck, vitest.
2. ✅ **Admin auth and UI shell:** first-user registration as admin, login and logout, Mantine layout.
3. ✅ **Dialect interface + SQLite adapter:** connect, introspect (tables, columns, PKs, FKs, types → logical
   types). UI: connection status and schema browser. In Docker, the SQLite file comes from a mounted volume
   (`DB_FILE`) that the other apps share.
4. ✅ **Sync users and devices:** local users with variables, device list, block and revoke.
5. **Profile designer**, in two parts:
   - 5a ✅ tables, columns, table direction + column sync modes, filters, policies, defaults, validation
     against the target database, user assignment.
   - 5b ✅ filter preview (rows a user would get, filter SQL checked by the dialect), publish → versions →
     diff ops (unit tests with fixtures).
6. ✅ **Change tracking (SQLite):** `_sl_` objects and triggers, install and uninstall from the UI, origin tagging.
7. ✅ **Protocol v1, pull side:** login, handshake with schema delta, snapshot paging, incremental pull, filter-exit
   deletes. Tests use a scripted fake device. A table is loaded again when its hash changes (filter, the user's
   values in it, columns, tracking `sinceVersion`), everything when the installation id changed or the counter is
   below the cursor (database restored from a backup). Devices show their last sync and profile version.
8. ✅ **Push and conflicts:** outbox batches, idempotency, 3-way merge, the policies, the manual conflict queue in the UI,
   identity-PK mapping, enforcement of directions and column modes.
9. ✅ **Live notifications:** WebSocket, change poller, reconnect behaviour. Admin changes (publish, users, variables,
   tracking) notify devices right away; blocked, revoked and disabled devices are disconnected.
10. **External user source and monitoring**, in two steps:
   - 10a ✅ external user source: users from a read-only query on the target database (bcrypt, argon2, sha256
     hashes), refreshed on a timer, on demand and on a failed sign-in; users who disappear are disabled, a
     failing or empty query changes nothing.
   - 10b ✅ sync log (with failed sign-ins), device status (online live, last error), dashboard with current
     problems, hourly pruning of recorded deletes once every device that synchronized in TRACKING_KEEP_DAYS
     has them (devices away longer load their tables again).
   - Later: tables a filter depends on (subqueries), so a change there loads the dependent table again on
     the devices.
   → After this, the server is complete on SQLite. Deploy it on the Linux Docker host.
11. ✅ **PostgreSQL dialect:** the full test suite runs against PG in `docker-compose.dev-dbs.yml` on the Linux host
    (`TEST_DB=postgres TEST_DB_HOST=<host> npm test`). Tables of every schema; sync-link's objects in their own
    schema (`DB_META_SCHEMA`). Triggers record changes unnumbered and sync-link numbers them in commit order
    before reading (no shared counter row, no missed long transactions); SECURITY DEFINER trigger functions;
    TRUNCATE reloads the table; rows read by a push are locked until it commits; filters run read-only.
12. ✅ **MySQL + MariaDB dialect** (one adapter, version quirks handled inside it). `DB_TYPE=mysql` or `mariadb`;
    the full test suite runs against MySQL 8.4 and MariaDB 11.4 in `docker-compose.dev-dbs.yml` (`TEST_DB=mysql`).
    Tables of the connected database; sync-link's tables there or in a database of their own (`DB_META_SCHEMA`).
    Triggers only append to a per-table log; sync-link numbers committed log rows in commit order before
    reading (READ COMMITTED). Prepared statements for everything with values; timeouts per server
    (`max_execution_time` / `max_statement_time`); TRUNCATE runs no triggers (documented: repair reloads).
13. ✅ **MSSQL dialect.** `DB_TYPE=mssql` (SQL Server 2016+, Azure SQL; driver `mssql`/tedious, pure JS); the full
    test suite runs against SQL Server 2022 in `docker-compose.dev-dbs.yml` (`TEST_DB=mssql`). Tables of every
    schema; sync-link's objects in their own schema. One statement-level trigger per table appends keys to a
    per-table log (sequence numbers, row locks only); sync-link numbers committed log rows (READPAST) before
    reading; reads in a snapshot where the database allows it. Values read exactly as text (decimal, dates);
    filters checked to stay one expression; an application trigger that ends the transaction makes the batch
    run again without that change. TRUNCATE and bulk loads run no triggers (documented: repair reloads).
14. ✅ **Oracle dialect.** `DB_TYPE=oracle` (19c+; driver `oracledb` in thin mode, pure JS); the full test suite
    runs against Oracle 23ai Free in `docker-compose.dev-dbs.yml` (`TEST_DB=oracle`). Tables of every schema
    but Oracle's own; upper-case names shown in lower case; sync-link's objects in its user's schema (or an
    existing `DB_META_SCHEMA`). A compound trigger per table (owned by sync-link's user, definer rights)
    appends keys to a per-table log; sync-link numbers committed log rows before reading (MVCC: readers
    never wait). Origin in a global temporary table of sync-link's transaction; refused changes are undone
    by savepoints; values read exactly as text; setup serialized by a lock row (DDL commits at once).
    TRUNCATE and partition operations run no triggers (documented: repair reloads).
15. **First client (for testing on Windows)**, done right after 10, in two steps:
   - 15a ✅ `@sync-link/client-core` (`clients/core`: storage-agnostic `SyncClient` with outbox, cursor,
     schema operations, read-only column guard, temporary keys; `MemoryStore`) and
     `@sync-link/client-node-sqlite` (`SqliteStore`). The device schema carries `foreignKeys`, so references
     to a temporary key move with it. End-to-end tests against the server with lost requests and responses,
     retries, conflicts, schema versions. Fixed on the way: an update's `base` is the value just before
     that change (a second change of a column conflicted with the first).
   - 15b ✅ live notifications in the client (WebSocket with backoff and pings, sync on `hello`/`sync`, stops
     when signed out, blocked or replaced) and the demo CLI (`npm run demo`) to try it against the Docker server.
16. **More clients**, in two steps:
   - 16a ✅ Cordova: `@sync-link/client-cordova` (`clients/cordova`: `CordovaSqliteStore` on cordova-sqlite-storage,
     which commits its transactions when a callback returns, so the store runs single statements and its own
     BEGIN/COMMIT, one transaction after the other; int64 read as text, binary stored as base64 text) and a
     plugin (`clients/cordova/plugin`: `window.syncLink`, one bundled file without the API schemas). Tested with
     the plugin's own JavaScript on a fake native side, in the end-to-end suite. The sync port answers CORS
     (`SYNC_CORS_ORIGINS`) for WebView origins; client ids fall back to `getRandomValues` outside secure contexts.
   - 16b ✅ .NET: `SyncLink.Client` (`clients/dotnet`, netstandard2.0 + net8.0: a C# port of the client with
     `MemoryStore`, the ADO.NET base `DbStore`), `SyncLink.Client.Sqlite` (Microsoft.Data.Sqlite) and
     `SyncLink.Client.SqlServer` (any SQL Server by connection string; datetime kept as text, decimals by value).
     xUnit on net8.0 and net48: the shared fixtures (new: `wire-values.json`, also checked by core), the
     stores, and the end-to-end cases against the built server (`npm run test:dotnet`).

## Verification
- Every milestone: `npm run typecheck` and `npm test` (vitest; config DB in memory, SQLite target DB in a temp file).
- Protocol and merge: table-driven tests from `packages/protocol/fixtures/*.json`.
- Robustness tests: a pull or push interrupted at each page, a duplicate batch, a row leaving the filter, a schema bump
  mid-session, external writes (direct SQL on the target DB) reaching the devices.
- From milestone 11: the same suites against each real DB. Start the DB on the Linux host with
  `docker compose -f docker-compose.dev-dbs.yml --profile <db> up -d`, then run the tests on Windows with
  `DB_TYPE=<db> DB_HOST=<linux host>`.
- Manual: on the Linux host run `docker compose up -d --build`, open `http://<host>:3000`, register the admin,
  design a profile, then sync with the demo CLI (milestone 15).

## Open points (defaults assumed unless you say otherwise)
- Tables without a PK can't be synced (or the admin picks a unique key).
- Identity-int PKs: the client uses a temporary negative ID, and the server returns the real ID → the client rewrites it.
- One admin account. The design allows more admins later.
