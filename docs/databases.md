# Databases

sync-link connects to one **target database**: the database whose data is synchronized to the
devices. Other applications keep using it as before. sync-link never changes its settings and only
adds its own objects, all named `_sl_*` (change tracking, see below).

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

### Change tracking in SQLite

**Change tracking** (web UI) creates these objects; nothing else in the database is changed:

| Object | What it is |
|---|---|
| `_sl_meta` | Installation id, the version of these objects, and how far recorded deletes were pruned (`pruned_version`) |
| `_sl_state` | One row: the change counter, and the origin of sync-link's own writes |
| `_sl_tables` | The tracked tables |
| `_sl_track_<table>` | One row per changed row of the table: its key, the counter value of its last change, deleted or not, origin, time. Rows of deleted rows are pruned once devices have them (hourly) |
| `_sl_ins_<table>`, `_sl_upd_<table>`, `_sl_del_<table>` | AFTER INSERT / UPDATE / DELETE triggers of the table |

- The triggers record the changes of **every** application. They make each write a little slower
  (two small extra writes per changed row).
- They are written so that they never make another application's write fail: they use no conflict
  clause (an `INSERT OR IGNORE` of an application would apply to them too), and they record nothing
  instead of failing if `_sl_state` is damaged.
- sync-link's own writes carry the device they came from (in `_sl_state.origin`, set and cleared
  inside sync-link's transaction), so a device is not sent its own changes back.
- A deleted row stays in its tracking table as "deleted", so devices learn about the delete.
- `_sl_batches` keeps the results of the devices' change batches (so a batch sent twice is applied
  once) and `_sl_keys` the keys the database gave rows that devices inserted with temporary keys.
  sync-link creates them with the first change a device sends.
- Installing or repairing a table takes a counter value of its own (`since_version`): devices see
  that the table's earlier changes may be incomplete and load it again.

Things to know:

- sync-link's own connection enables `foreign_keys` (a setting of that connection only): the
  database's declared foreign keys and their cascades apply to the devices' changes.
- Date and time values from devices are written in SQLite's own format `YYYY-MM-DD HH:MM:SS` (as
  `CURRENT_TIMESTAMP` writes them), with the offset if the device sent one.
- Guids are stored as the device sends them (lower-case). Rows are found by guid keys stored in
  upper or lower case; a foreign key column holding an upper-case guid of another table does not
  match a lower-case one in SQLite: store guids in lower case.

- **Migrations that rebuild a table** (create a new table, copy the rows, drop the old one, rename
  the new one: the usual way to change a SQLite table) drop its triggers. Change tracking then shows
  **Triggers missing**: **Repair** the table, and devices load it again.
- `REPLACE` / `INSERT OR REPLACE` that removes *other* rows because of a UNIQUE constraint (not the
  primary key) does not fire delete triggers in SQLite (unless the application enables
  `recursive_triggers`): devices keep those rows until the table is loaded again.
- Never drop `_sl_*` objects by hand while their triggers exist: the other applications' writes would
  then fail. Use **Stop tracking** or **Remove from the database** in the web UI; they drop the triggers first.

