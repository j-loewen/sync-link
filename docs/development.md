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
```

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

### PostgreSQL and the other databases

The adapters for database servers are developed against containers on the Docker host
(`docker-compose.dev-dbs.yml`, one profile per database):

```sh
# on the Docker host
docker compose -f docker-compose.dev-dbs.yml --profile pg up -d    # PostgreSQL 17, with the sample in database sample
```

For `npm run dev` against it, put in `apps/server/.env.dev`: `DB_TYPE=postgres`, `DB_HOST=<docker host>`,
`DB_NAME=sample`, `DB_USER=postgres`, `DB_PASSWORD=sync-link-dev`. The sample for PostgreSQL is
`samples/sample.postgres.sql` (the same tables and rows as `samples/sample.sql`).

Tests:

```sh
TEST_DB_HOST=<docker host> npm test                   # also runs the PostgreSQL adapter's tests
TEST_DB=postgres TEST_DB_HOST=<docker host> npm test  # and the server's sync tests against PostgreSQL
```

(PowerShell: `$env:TEST_DB='postgres'; $env:TEST_DB_HOST='<docker host>'; npm test`.) `TEST_DB_PORT`,
`TEST_DB_USER` and `TEST_DB_PASSWORD` default to the compose file's `5432`, `postgres` and
`sync-link-dev`. Every test creates a database of its own (`sl_test_...`) and drops it afterwards.
Without `TEST_DB_HOST` the PostgreSQL tests are skipped; `TEST_DB` (default `sqlite`) selects the database
of the server tests that use the sample (`test/sync-world.ts`, `packages/dialects/test/targets.ts`).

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
server (the PostgreSQL driver, pure JavaScript, is in the bundle); only the native SQLite module is installed next to the bundle.
