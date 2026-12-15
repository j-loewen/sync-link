# Configuration

All settings are environment variables. With Docker Compose they go in `.env` next to
`docker-compose.yml` (start from `.env.example`).

## Container and server

| Variable | Default | Meaning |
|---|---|---|
| `ADMIN_HOST_PORT` | `8090` | Host port of the admin web UI (compose only). |
| `SYNC_HOST_PORT` | `8091` | Host port of the sync API for devices (compose only). |
| `ADMIN_PORT` | `3000` | Port of the admin web UI inside the container. |
| `SYNC_PORT` | `3001` | Port of the sync API inside the container. Must differ from `ADMIN_PORT`. |
| `HOST` | `0.0.0.0` | Address both ports listen on. |
| `DATA_DIR` | `/data` (image), `./data` (dev) | Holds `config.db`, the server's own configuration. |
| `CONFIG_DB_PATH` | `<DATA_DIR>/config.db` | Path of the configuration database. |
| `SESSION_DAYS` | `7` | Admin web UI sign-in lifetime in days; extended while in use. |
| `COOKIE_SECURE` | `false` | `true` when the admin web UI is served over https (marks the session cookie Secure). |
| `TRUST_PROXY` | `false` | `true` behind a reverse proxy, so client IPs are correct. |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. |
| `TZ` | `UTC` | Time zone of log timestamps. |

## Target database

The database whose data is synchronized. Coming in milestone 3 (SQLite first):
`DB_TYPE`, `DB_FILE`, later `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` / `DB_URL`, `DB_META_SCHEMA`.
