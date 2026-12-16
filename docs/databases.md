# Databases

sync-link connects to one **target database**: the database whose data is synchronized to the
devices. Other applications keep using it as before. sync-link never changes its settings and only
adds its own objects, all named `_sl_*` (change tracking, see below).

The **Database** page of the web UI shows whether the connection works, and every table with its
columns, keys and how each column type is synchronized ("sync type"). A table needs a **primary
key** to be synchronized; tables without one are marked.

Supported so far: **SQLite** and **PostgreSQL**. MySQL/MariaDB, SQL Server and Oracle follow, one at a time.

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

## PostgreSQL

```env
DB_TYPE=postgres
DB_HOST=db.example.lan
#DB_PORT=5432
DB_NAME=erp
DB_USER=sync_link
DB_PASSWORD=...
#DB_SSL=off              # on: TLS, the server's certificate is verified; no-verify: TLS without checking it
#DB_META_SCHEMA=sync_link
```

or the whole connection as one URL: `DB_URL=postgres://sync_link:...@db.example.lan:5432/erp?sslmode=require`
(DB_HOST, DB_PORT, DB_NAME, DB_USER and DB_PASSWORD are then not used).

Tables of **every schema** are shown and can be synchronized (except PostgreSQL's own and
sync-link's). Lists show a table with its schema unless it is `public`. A profile can hold one table
of a name: two tables of the same name in different schemas cannot be in the same profile.

### The database user

Give sync-link a user of its own. It needs:

- `CONNECT` on the database, and `USAGE` on the schemas of the synchronized tables;
- `SELECT` on the synchronized tables (and on tables their row filters read); `INSERT`, `UPDATE`,
  `DELETE` on the tables devices write to, and `USAGE` on the sequences of their identity / serial keys;
- for change tracking: the `TRIGGER` privilege on the tracked tables (or owning them), and
  `CREATE` on the database, so sync-link can create its schema (`DB_META_SCHEMA`, default
  `sync_link`). Or create the schema yourself and give the user `CREATE` and `USAGE` on it, or
  set `DB_META_SCHEMA` to a schema it may create objects in (for example `public`).

```sql
CREATE ROLE sync_link LOGIN PASSWORD '...';
GRANT CONNECT, CREATE ON DATABASE erp TO sync_link;
GRANT USAGE ON SCHEMA public TO sync_link;
GRANT SELECT, INSERT, UPDATE, DELETE, TRIGGER ON ALL TABLES IN SCHEMA public TO sync_link;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO sync_link;
```

The other applications' users need no rights on sync-link's schema: the trigger functions run as
the user who installed them (`SECURITY DEFINER`).

| Native type | Sync type |
|---|---|
| `smallint`, `integer` (`serial`) | `int32` |
| `bigint` (`bigserial`) | `int64` |
| `numeric(p,s)`, `money` | `decimal` |
| `real`, `double precision` | `float` |
| `boolean` | `bool` |
| `varchar(n)`, `char(n)` | `string(n)` |
| `text`, `varchar` without a length, `citext`, `json`, `jsonb`, `xml`, enums | `text` |
| `date` | `date` |
| `timestamp`, `timestamptz` | `datetime` |
| `uuid` | `guid` |
| `bytea` | `binary` |
| domains | the sync type of their base type |
| arrays, ranges, `interval`, `time`, geometric and network types, ... | unsupported |

Identity columns and `serial` columns are assigned by the database (auto in the schema browser).
Decimals are sent as PostgreSQL writes them, with the column's scale (`24.90`). `timestamptz`
values are sent in UTC (`2026-12-15T10:00:00Z`); sync-link's own connections use the time zone UTC
(a setting of those connections only).

### Change tracking in PostgreSQL

**Change tracking** creates these objects; nothing else in the database is changed:

| Object | What it is |
|---|---|
| schema `sync_link` (`DB_META_SCHEMA`) | Holds everything below except the triggers. Created if missing; removed again by **Remove from the database** if sync-link created it and it is empty |
| `_sl_meta` | Installation id, the version of these objects, how far recorded deletes were pruned |
| `_sl_state`, `_sl_version_seq` | The change counter, and the numbers given to changes |
| `_sl_tables` | The tracked tables |
| `_sl_track_<table>` | One row per changed row of the table: its key, the number of its last change, deleted or not, origin, time |
| `_sl_fn_<table>()` | The trigger function of the table |
| triggers `_sl_changes` and `_sl_truncate` on the table | AFTER INSERT / UPDATE / DELETE (each row) and AFTER TRUNCATE |
| `_sl_batches`, `_sl_keys` | Results of the devices' change batches and keys given to rows inserted with temporary keys |

- The triggers record changes **without a number**. sync-link numbers them in the order they
  become visible, each time before it reads changes (every few seconds while devices are connected
  live). Changes of a transaction still running are numbered once it commits. So a device never
  misses a change of a long transaction that commits after newer ones, and the triggers never make
  writers of different tables wait for each other on a shared counter.
- The triggers never wait for sync-link: numbering skips rows that a running transaction holds.
- `TRUNCATE` of a tracked table marks it for reloading: devices load it again.
- sync-link's own writes carry the device they came from in the setting `sync_link.origin`, set for
  sync-link's transaction only (`set_config(..., true)`): writes of other applications never carry it.
- Rows that sync-link changes for a device are locked (`SELECT ... FOR UPDATE`) from reading them to
  the end of the batch, so no other writer changes them between the merge and the write. A batch
  waits at most 10 seconds for rows other transactions hold; then the device retries later.
- A row filter runs in a read-only transaction: a filter that calls a function which writes (such as
  `nextval`) fails. Filter variables are bound as parameters of unknown type: PostgreSQL takes the
  type from the column they are compared with. Where it cannot (`{{user.x}} IS NULL`), write a cast:
  `CAST({{user.x}} AS integer) IS NULL`.
- Queries of the admin (previews, the user source) and row filters may run 30 seconds at most.
- A migration that drops and recreates a table loses its triggers: change tracking shows **Triggers
  missing**; **Repair** it. `ALTER TABLE` keeps them.
- Disabling triggers (`ALTER TABLE ... DISABLE TRIGGER`, or `session_replication_role = replica` in a
  session that writes) hides changes from sync-link; change tracking shows disabled triggers as
  **Triggers missing**.

