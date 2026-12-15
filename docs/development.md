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

Try the production bundle without Docker: `npm run build`, then `node apps/server/dist/index.js`
(admin UI and API on :3000, sync API on :3001, data in `./data`).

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
server; only the native SQLite module is installed next to the bundle.
