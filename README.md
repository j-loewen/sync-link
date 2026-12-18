# sync-link

Keeps a server database and the local databases of offline-capable apps in sync.

- **Server** (this repository, one Docker container): connects to your database (SQLite, PostgreSQL,
  MySQL, MariaDB, SQL Server or Oracle), tracks its changes,
  hands each device the tables, columns and rows it is allowed to have, takes the device's offline
  changes back and resolves conflicts.
- **Admin web UI** (port 3000 in the container): sign in as admin, design what is synchronized to whom.
- **Sync API** (port 3001 in the container): used by the client libraries only.
- **Client libraries** (`clients/`): small libraries for apps, one per platform and local database;
  TypeScript with SQLite for Node, a Cordova plugin, and .NET with SQLite or SQL Server
  ([docs/clients.md](docs/clients.md)).

## Run it

On the Docker host:

```sh
git clone <this repo> sync-link && cd sync-link
cp .env.example .env        # adjust ports and the target database
docker compose up -d --build
```

Open `http://<host>:8090` for the admin UI; devices sync against `http://<host>:8091`.

## Documentation

- [docs/administration.md](docs/administration.md) — first start, admin account
- [docs/configuration.md](docs/configuration.md) — all settings
- [docs/databases.md](docs/databases.md) — connecting the database to synchronize
- [docs/development.md](docs/development.md) — working on the code
- [docs/clients.md](docs/clients.md) — the client libraries: using them in an app, writing a store
- [docs/protocol.md](docs/protocol.md) — the device protocol, for client library authors

## License

The sync-link server (`apps/`, `packages/dialects`) is free software under the [GNU Affero General Public License v3.0](LICENSE.txt) or later. You may use, change and share it. If you run a changed version for others, for example as a service, you have to offer them its source code too.

The client libraries and what they are built from (`clients/`, `packages/protocol`, `packages/core`) are under the [MIT License](clients/core/LICENSE.txt): use them in any app, open or closed source. Each of them carries its own `LICENSE.txt`.
