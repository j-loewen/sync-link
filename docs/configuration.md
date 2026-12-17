# Configuration

All settings are environment variables. With Docker Compose they go in `.env` next to
`docker-compose.yml` (start from `.env.example`).

## Container and server

| Variable | Default | Meaning |
|---|---|---|
| `ADMIN_HOST_PORT` | `8090` | Host port of the admin web UI (compose only). |
| `SYNC_HOST_PORT` | `8091` | Host port of the sync API for devices (compose only). |
| `PUID` / `PGID` | `1000` / `1000` | User and group id the server runs as; the files in `./data` are given to them at start. Use these, not compose's `user:` (see below). |
| `ADMIN_PORT` | `3000` | Port of the admin web UI inside the container. |
| `SYNC_PORT` | `3001` | Port of the sync API inside the container. Must differ from `ADMIN_PORT`. |
| `HOST` | `0.0.0.0` | Address both ports listen on. |
| `DATA_DIR` | `/data` (image), `./data` (dev) | Holds `config.db`, the server's own configuration. |
| `CONFIG_DB_PATH` | `<DATA_DIR>/config.db` | Path of the configuration database. |
| `SESSION_DAYS` | `7` | Admin web UI sign-in lifetime in days; extended while in use. |
| `COOKIE_SECURE` | `false` | `true` when the admin web UI is served over https (marks the session cookie Secure). |
| `TRUST_PROXY` | `false` | `true` behind a reverse proxy, so client IPs are correct. |
| `LIVE_POLL_SECONDS` | `2` | While devices are connected live: how often the server checks the database for new changes (one small query), in seconds (0.1–300). Devices are told within about this time. |
| `LIVE_CHECK_SECONDS` | `300` | While devices are connected live: how often the server checks whether row filters that depend on other tables or the date give them other rows now, in seconds (10–86400). It reads the keys of those tables' rows once per different filter and user values. Devices also check with every sync. |
| `SYNC_LOG_DAYS` | `30` | Days the sync log keeps its entries (1–3650). |
| `TRACKING_KEEP_DAYS` | `30` | Recorded deletes in the tracking tables are pruned once every device that synchronized within this many days has pulled them (1–3650). A device away longer loads its tables again on its next sync. |
| `SYNC_CORS_ORIGINS` | `*` | Web origins that may call the sync API from a browser or WebView app (CORS), e.g. `https://localhost,app://localhost` for Cordova on Android and iOS; `*` for any, `none` for no browser app. `*` is safe: devices authenticate with a token they hold, never with cookies. The admin API never answers other origins. |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. |
| `TZ` | `UTC` | Time zone of log timestamps. |

### Why not `user:` in the compose file

Docker creates a missing bind-mount folder (`./data`) as root. The container therefore starts as
root, gives `/data` to `PUID:PGID` and only then starts the server as that user. Started with
`user:`, it cannot change the owner, and the server stops with *Cannot write to the data directory*.

## Target database

The database whose data is synchronized; see [databases.md](databases.md) for each type. Without
`DB_TYPE` the server runs, and the web UI says that no database is configured. A wrong setting or an
unreachable database does not stop the server either: the *Database* page shows the problem, and the
server retries every 30 seconds.

| Variable | Default | Meaning |
|---|---|---|
| `DB_TYPE` | — | `sqlite`, `postgres`, `mysql` or `mariadb` (the same adapter), `mssql` (SQL Server, Azure SQL), `oracle`. |
| `DB_FILE` | — | SQLite: path of the database file **inside the container**, e.g. `/target/business.db`. |
| `DB_HOST` | — | Database servers: host name or IP address. SQL Server: `host\instance` for a named instance. |
| `DB_PORT` | `5432` / `3306` / `1433` / `1521` | Database servers: the port (PostgreSQL / MySQL and MariaDB / SQL Server / Oracle; a named SQL Server instance without `DB_PORT`: the port SQL Server Browser tells). |
| `DB_NAME` | — | Database servers: the database. Oracle: the service name (`FREEPDB1`, `ERP`), not the SID. |
| `DB_USER` | `postgres` / `root` / `sa` / — | Database servers: the user sync-link signs in as ([PostgreSQL permissions](databases.md#the-database-user), [MySQL permissions](databases.md#the-database-user-1), [SQL Server permissions](databases.md#the-database-user-2), [Oracle permissions](databases.md#the-database-user-3)). Oracle has no default user. |
| `DB_PASSWORD` | — | Database servers: its password. |
| `DB_URL` | — | Database servers: the whole connection as `postgres://user:password@host:port/database?sslmode=...` or `mysql://user:password@host:port/database` or `mssql://user:password@host:port/database` (SQL Server also takes an ADO.NET connection string: `Server=host,port;Database=...;User Id=...;Password=...`) or `oracle://user:password@host:port/service` (Oracle also takes a connect string, `host:port/service` or a `(DESCRIPTION=...)` descriptor, with `DB_USER` and `DB_PASSWORD`), instead of the five above. |
| `DB_SSL` | `off` | Database servers: `on` connects with TLS and verifies the server's certificate; `no-verify` uses TLS without verifying it (SQL Server's self-signed certificate). Azure SQL needs `on`. Oracle: `on` and `no-verify` connect with `tcps`. |
| `DB_META_SCHEMA` | `sync_link` / — | Where sync-link's own objects go. PostgreSQL: their schema (created if missing). MySQL and MariaDB: a database of their own (created if missing); empty: the target database. SQL Server: their schema (created if missing). Oracle: an existing schema (user; sync-link creates no users); empty: the schema of `DB_USER`. |
