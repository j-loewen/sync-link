# Databases

sync-link connects to one **target database**: the database whose data is synchronized to the
devices. Other applications keep using it as before. sync-link never changes its settings and only
adds its own objects, all named `_sl_*` (from milestone 6: change tracking).

The **Database** page of the web UI shows whether the connection works, and every table with its
columns, keys and how each column type is synchronized ("sync type"). A table needs a **primary
key** to be synchronized; tables without one are marked.

Supported so far: **SQLite**. PostgreSQL, MySQL/MariaDB, SQL Server and Oracle follow, one at a time.

## Sync types

Every column type is mapped to a database-neutral type, which the client libraries map to their
own database's types:

| Sync type | Meaning |
|---|---|
| `string(n)` | Text of at most *n* characters |
| `text` | Text of any length |
| `int32`, `int64` | Whole numbers (32 / 64 bit) |
| `decimal(p,s)` | Exact number with *p* digits, *s* of them after the decimal point |
| `float` | Floating-point number |
| `bool` | true / false |
| `date`, `datetime` | Calendar date; date and time |
| `guid` | UUID |
| `binary` | Bytes |

A column whose type cannot be mapped is shown as **unsupported**; it cannot be synchronized.

## SQLite

```env
DB_TYPE=sqlite
DB_FILE=/target/business.db
```

and mount the folder that holds the file into the container (`docker-compose.yml`):

```yaml
    volumes:
      - ./data:/data
      - /srv/business-db:/target
```

- The file must exist; sync-link never creates an empty database.
- Mount the **folder**, not just the file: SQLite writes journal files next to the database.
- The server runs as `PUID:PGID` (default 1000:1000). It needs read and write access to the file
  and to its folder. sync-link does not change their owner: they belong to the other applications.
- Keep the file on a **local disk** of the Docker host. SQLite's locking does not work reliably over
  network shares (SMB, NFS), and the other applications must run on the same host (for example as
  containers mounting the same folder).

SQLite accepts any type name. sync-link reads them the way schemas written for other databases use
them, then falls back to SQLite's own rules:

| Declared type | Sync type |
|---|---|
| `INTEGER`, `BIGINT`, `INT8` (and unknown names containing `INT`) | `int64` |
| `INT`, `SMALLINT`, `TINYINT`, `MEDIUMINT`, `INT2`, `INT4` | `int32` |
| `VARCHAR(n)`, `NVARCHAR(n)`, `CHAR(n)`, `CHARACTER(n)` | `string(n)` |
| `TEXT`, `CLOB`, `JSON`, `VARCHAR` without a length | `text` |
| `DECIMAL(p,s)`, `NUMERIC(p,s)`, `NUMBER`, `MONEY` | `decimal` |
| `REAL`, `FLOAT`, `DOUBLE` | `float` |
| `BOOLEAN`, `BOOL`, `BIT` | `bool` |
| `DATE` | `date` |
| `DATETIME`, `TIMESTAMP` | `datetime` |
| `UUID`, `GUID`, `UNIQUEIDENTIFIER` | `guid` |
| `BLOB`, `BINARY`, `VARBINARY`, `JSONB` | `binary` |
| no type at all | unsupported |
| anything else | `decimal` (SQLite's "numeric" rule) |

An `INTEGER PRIMARY KEY` column is SQLite's row id: the database assigns it ("auto" in the schema browser).
