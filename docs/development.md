# Development

Requirements: Node.js 22 or newer. Docker is not needed on the development machine; the image is
built and run on the Docker host.

```sh
npm install
npm run dev          # admin API http://localhost:3000, sync API http://localhost:3001,
                     # admin UI with hot reload http://localhost:5173 (proxies /api to :3000)
npm test
npm run typecheck
npm run build        # production bundle in apps/server/dist (server + admin UI in dist/public)
npm run test:dotnet  # the .NET client (clients/dotnet): needs the .NET SDK 8+ (on Windows also net48)
```

GitHub Actions (`.github/workflows/ci.yml`) runs all of it on every push to `main` and every pull
request: typecheck, tests and build on Node 22 and 24, the tests on each database server of
`docker-compose.dev-dbs.yml` (the same images as below), and the .NET client on Linux (with SQL
Server) and Windows (with net48).

## A target database for development

```sh
npm run sample-db                                       # apps/server/data/sample.db
cp apps/server/.env.dev.example apps/server/.env.dev    # DB_TYPE=sqlite, DB_FILE=./data/sample.db
```

`npm run dev` reads `apps/server/.env.dev` if it exists (the Docker `.env` is not read in development).
The sample (`samples/sample.sql`) is a small field-service database: regions, technicians,
customers, products, work orders and their lines. It covers integer, text and UUID keys, a
composite key, foreign keys, defaults, a generated column and a table without a primary key; the
dialect tests use it too.

### PostgreSQL, MySQL, MariaDB, SQL Server and Oracle

The adapters for database servers are developed against containers on the Docker host
(`docker-compose.dev-dbs.yml`, one profile per database):

```sh
# on the Docker host
docker compose -f docker-compose.dev-dbs.yml --profile pg up -d        # PostgreSQL 17 (port 5432)
docker compose -f docker-compose.dev-dbs.yml --profile mysql up -d     # MySQL 8.4 (port 3306)
docker compose -f docker-compose.dev-dbs.yml --profile mariadb up -d   # MariaDB 11.4 (port 3307)
docker compose -f docker-compose.dev-dbs.yml --profile mssql up -d     # SQL Server 2022 Developer (port 1433)
docker compose -f docker-compose.dev-dbs.yml --profile oracle up -d    # Oracle 23ai Free (port 1521)
```

Each loads the sample into the database `sample`; the password is `sync-link-dev` (SQL Server, whose
password policy wants more: `Sync-link-dev1`, user `sa`). Oracle has users instead of databases: the sample is
the schema `SAMPLE` (password `sync_link_dev`) in the service `FREEPDB1`; `SYSTEM` has the same password.

For `npm run dev` against one, put in `apps/server/.env.dev`: `DB_TYPE=postgres` (or `mysql`, `mariadb`, `mssql`, `oracle`),
`DB_HOST=<docker host>`, `DB_PORT` if not the default, `DB_NAME=sample`, `DB_USER=postgres` (MySQL and
MariaDB: `root`; SQL Server: `sa`), `DB_PASSWORD=sync-link-dev` (SQL Server: `Sync-link-dev1`); Oracle: `DB_NAME=FREEPDB1`,
`DB_USER=sample`, `DB_PASSWORD=sync_link_dev`. The samples
`samples/sample.postgres.sql`, `samples/sample.mysql.sql`, `samples/sample.mssql.sql` and `samples/sample.oracle.sql` have the same tables and rows as `samples/sample.sql`.

Tests:

```sh
TEST_DB=postgres TEST_DB_HOST=<docker host> npm test                    # PostgreSQL
TEST_DB=mysql TEST_DB_HOST=<docker host> npm test                       # MySQL
TEST_DB=mysql TEST_DB_HOST=<docker host> TEST_DB_PORT=3307 npm test     # MariaDB (the same adapter)
TEST_DB=mssql TEST_DB_HOST=<docker host> npm test                       # SQL Server
TEST_DB=oracle TEST_DB_HOST=<docker host> npm test                      # Oracle
```

(PowerShell: `$env:TEST_DB='postgres'; $env:TEST_DB_HOST='<docker host>'; npm test`.) `TEST_DB_PORT`,
`TEST_DB_USER` and `TEST_DB_PASSWORD` default to the compose file's ports (`5432`, `3306`, `1433`, `1521`), `postgres` / `root` / `sa` / `system`
and `sync-link-dev` (SQL Server: `Sync-link-dev1`, Oracle: `sync_link_dev`). Every test creates a database of its own (`sl_test_...`;
Oracle: a user, in the service `TEST_DB_NAME`, default `FREEPDB1`) and drops it afterwards.
`TEST_DB` (default `sqlite`) selects the database of the server tests that use the sample
(`test/sync-world.ts`, `packages/dialects/test/targets.ts`); a database type's own adapter tests run
only when `TEST_DB` is that type. On a database server the test timeout is 30 s (DDL is slower than SQLite's).

Try the production bundle without Docker: `npm run build`, then `node apps/server/dist/index.js`
(admin UI and API on :3000, sync API on :3001, data in `./data`).

## Trying a client

With `npm run dev` running against the sample database (and a profile published and assigned to a
user in the admin UI): `npm run demo -- login http://localhost:3001 <user>`, then `npm run demo -- sync`.
See [clients.md](clients.md#demo-cli).

## Two listeners

`apps/server/src/index.ts` starts two Fastify apps in one process:

- `admin-app.ts` on `ADMIN_PORT`: the admin web UI and its JSON API under `/api`.
- `sync-app.ts` on `SYNC_PORT`: the device protocol under `/sync` (see [protocol.md](protocol.md)).

They share the configuration database but no routes; tests check that each answers 404 for the other's API.

## Configuration database

The server's own data (admins, sync users, devices, profiles, ...) is in SQLite (`config.db`), accessed
with Drizzle. After changing `apps/server/src/db/schema.ts`:

```sh
npm run db:generate -w @sync-link/server -- --name <what-changed>
```

Check the generated SQL in `apps/server/drizzle/`; migrations run at startup.

## Docker

On the Docker host: `docker compose up -d --build`. The image builds the admin UI and bundles the
server (the PostgreSQL and MySQL drivers, pure JavaScript, are in the bundle); only the native SQLite module is installed next to the bundle.
