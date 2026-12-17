# Databases

sync-link connects to one **target database**: the database whose data is synchronized to the
devices. Other applications keep using it as before. sync-link never changes its settings and only
adds its own objects, all named `_sl_*` (change tracking, see below).

The **Database** page of the web UI shows whether the connection works, and every table with its
columns, keys and how each column type is synchronized ("sync type"). A table needs a **primary
key** to be synchronized; tables without one are marked.

Supported: **SQLite**, **PostgreSQL**, **MySQL**, **MariaDB**, **SQL Server** and **Oracle**.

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
| `date`, `datetime`, `time` | Calendar date; date and time; time of day |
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
| `TIME` | `time` |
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
| `time` | `time` |
| `uuid` | `guid` |
| `bytea` | `binary` |
| domains | the sync type of their base type |
| arrays, ranges, `interval`, `timetz`, geometric and network types, ... | unsupported |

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

## MySQL and MariaDB

One adapter serves both (MySQL 8.0 or newer, MariaDB 10.6 or newer); it asks the server which one
it is and handles the few differences itself.

```env
DB_TYPE=mysql            # or mariadb: the same
DB_HOST=db.example.lan
#DB_PORT=3306
DB_NAME=erp
DB_USER=sync_link
DB_PASSWORD=...
#DB_SSL=off              # on: TLS, the server's certificate is verified; no-verify: TLS without checking it
#DB_META_SCHEMA=         # a database of its own for sync-link's tables; empty: the target database
```

or the whole connection as one URL: `DB_URL=mysql://sync_link:...@db.example.lan:3306/erp`.

The tables of the database `DB_NAME` are shown and can be synchronized (MySQL's databases are what
other databases call schemas; tables of other databases are not offered).

With `DB_SSL=off` and MySQL 8's default sign-in (`caching_sha2_password`), the driver fetches the
server's public key to send the password: use `DB_SSL=on` where the network between sync-link and
the database is not trusted.

### The database user

Give sync-link a user of its own. It needs:

- `SELECT` on the synchronized tables (and on tables their row filters read); `INSERT`, `UPDATE`,
  `DELETE` on the tables devices write to;
- for change tracking: the `TRIGGER` privilege on the tracked tables, and `CREATE` and `DROP` for
  sync-link's own `_sl_*` tables: on the target database, or on the database `DB_META_SCHEMA`
  (sync-link creates it if it may);
- when **binary logging** is on (the default of MySQL 8, used for replication and point-in-time
  recovery), MySQL lets only users with `SUPER` create triggers, unless the server setting
  `log_bin_trust_function_creators` is `1`. Set it (a decision for the database's administrator), or
  install change tracking once with an administrator's account.

```sql
CREATE USER 'sync_link'@'%' IDENTIFIED BY '...';
GRANT SELECT, INSERT, UPDATE, DELETE, TRIGGER, CREATE, DROP ON erp.* TO 'sync_link'@'%';
-- MySQL with binary logging, if you choose so:  SET PERSIST log_bin_trust_function_creators = 1;
```

The triggers run with the rights of the user who installed them (their `DEFINER`): the other
applications' users need no rights on sync-link's tables. **Do not drop or rename that user while
tracking is installed**: MySQL would then refuse every write to the tracked tables. Remove the
tracking first.

| Native type | Sync type |
|---|---|
| `tinyint(1)` (`BOOLEAN`), `bit(1)` | `bool` |
| `tinyint`, `smallint`, `mediumint`, `int`, `year` | `int32` (`int unsigned`: `int64`) |
| `bigint` | `int64` (`bigint unsigned`: `decimal(20,0)`) |
| `decimal(p,s)` | `decimal` |
| `float`, `double` | `float` |
| `varchar(n)`, `char(n)` | `string(n)` |
| `text` types, `json`, `enum`, `set` | `text` |
| `date` | `date` |
| `datetime`, `timestamp` | `datetime` |
| `time` | `time` (durations beyond a day arrive as text; devices cannot send them) |
| `uuid` (MariaDB) | `guid` |
| `binary`, `varbinary`, `blob` types | `binary` |
| `bit(n)`, spatial types, ... | unsupported |

`AUTO_INCREMENT` columns are assigned by the database (auto in the schema browser). MySQL has no
guid type: a UUID in `char(36)` is `string(36)`, sent as stored. `timestamp` values are sent in UTC
(`2026-12-15T10:00:00Z`), `datetime` values as stored; date and time values from devices are
written in UTC without an offset (MySQL and MariaDB take no `Z`). Zero dates (`0000-00-00`) are sent
as null. Text keys are compared the way the column's collation compares them (often case-insensitive).

sync-link's own connections set, for themselves only: the time zone UTC, `STRICT_ALL_TABLES` (a
device's value that does not fit is refused instead of cut off), and how long they wait for locks.
Because of the UTC time zone, a `DEFAULT CURRENT_TIMESTAMP` of a `datetime` column is filled in UTC in
rows that devices insert; applications that write local time into such a column should give the
column a default in the profile instead (or store `timestamp`, which MySQL keeps in UTC anyway).

### Change tracking in MySQL and MariaDB

**Change tracking** creates these objects; nothing else in the database is changed:

| Object | What it is |
|---|---|
| `_sl_meta` | Installation id, the version of these objects, how far recorded deletes were pruned |
| `_sl_state` | The change counter |
| `_sl_tables` | The tracked tables |
| `_sl_log_<table>` | What the triggers write: one row per change, not numbered yet |
| `_sl_track_<table>` | One row per changed row of the table: its key, the number of its last change, deleted or not, origin, time |
| triggers `_sl_ins_<table>`, `_sl_upd_<table>`, `_sl_del_<table>` on the table | AFTER INSERT / UPDATE / DELETE |
| `_sl_batches`, `_sl_keys` | Results of the devices' change batches and keys given to rows inserted with temporary keys |

All of them are in the target database, or in the database `DB_META_SCHEMA` (except the triggers,
which MySQL keeps with their table). A database sync-link created is removed again by **Remove from
the database** when it is empty. Use one `DB_META_SCHEMA` database per target database.

- The triggers only append a row to the table's log: they never wait for sync-link, and writers of
  different rows never wait for each other there. sync-link numbers the logged changes in the order
  they become visible (it reads committed rows only), each time before it reads changes, and moves
  them into the tracking table. So a device never misses a change of a long transaction that commits
  after newer ones.
- Numbering uses `READ COMMITTED` on sync-link's own tables. With `binlog_format = STATEMENT` MySQL
  refuses that: keep the default `ROW` (MySQL) or `MIXED` (MariaDB).
- **`TRUNCATE TABLE` runs no triggers** in MySQL: devices keep the rows until the table is loaded
  again. After truncating a tracked table, **Repair** it in change tracking: devices load it again.
- sync-link's own writes carry the device they came from in the user variable `@sync_link_origin` of
  its own connection, set for the time of its transaction only.
- Rows that sync-link changes for a device are locked (`SELECT ... FOR UPDATE`) from reading them to
  the end of the batch. A batch waits at most 10 seconds for rows other transactions hold
  (`innodb_lock_wait_timeout` of sync-link's connections); then the device retries later.
- A row filter runs in a read-only transaction, as a prepared statement (one statement only; its
  variables are bound by the server). Queries of the admin (previews, the user source) and row
  filters may run 30 seconds at most (`max_execution_time` in MySQL, `max_statement_time` in MariaDB).
- MySQL cannot change tables and triggers in one transaction: installing or repairing tracking takes
  a few steps. Devices that sync meanwhile load the table again afterwards.
- A migration that drops and recreates a table loses its triggers: change tracking shows **Triggers
  missing**; **Repair** it. `ALTER TABLE` keeps them.

## SQL Server

SQL Server 2016 or newer, Azure SQL Database and Azure SQL Managed Instance; sign-in with a SQL
Server login (user name and password).

```env
DB_TYPE=mssql            # or sqlserver: the same
DB_HOST=db.example.lan   # a named instance: db.example.lan\SQLEXPRESS
#DB_PORT=1433            # with a named instance and no DB_PORT, SQL Server Browser tells the port
DB_NAME=erp
DB_USER=sync_link
DB_PASSWORD=...
#DB_SSL=off              # on: encrypted, the server's certificate is verified; no-verify: encrypted, any certificate
#DB_META_SCHEMA=sync_link
```

or the whole connection as one URL, `DB_URL=mssql://sync_link:...@db.example.lan:1433/erp`, or as an
ADO.NET connection string: `DB_URL=Server=db.example.lan,1433;Database=erp;User Id=sync_link;Password=...;Encrypt=true`.

Azure SQL requires encryption: `DB_SSL=on`. A server with a self-signed certificate (the default
of a fresh installation) needs `DB_SSL=no-verify` when it forces encryption.

The tables of every schema of the database are shown (`dbo.customers`, `sales.orders`), except
sync-link's own schema, temporal history tables and `sysdiagrams`.

### The database user

Give sync-link a login of its own. It needs:

- `SELECT` on the synchronized tables (and on tables their row filters read); `INSERT`, `UPDATE`,
  `DELETE` on the tables devices write to;
- for change tracking: `ALTER` on the tracked tables (to create their triggers), and `CREATE TABLE`
  and `CREATE SCHEMA` in the database, so sync-link can create its schema (`DB_META_SCHEMA`, default
  `sync_link`), which it then owns. Or create the schema yourself and make the user its owner
  (`ALTER AUTHORIZATION ON SCHEMA::sync_link TO sync_link`) instead of granting `CREATE SCHEMA`.

```sql
CREATE LOGIN sync_link WITH PASSWORD = '...';
USE erp;
CREATE USER sync_link FOR LOGIN sync_link;
GRANT SELECT, INSERT, UPDATE, DELETE, ALTER ON SCHEMA::dbo TO sync_link;
GRANT CREATE TABLE, CREATE SCHEMA TO sync_link;
```

The other applications' users need no rights on sync-link's schema:

- when the tracked tables and sync-link's schema have the same owner (`dbo`: install change tracking
  as a member of `db_owner`, then sync-link creates its schema for `dbo`), the triggers reach
  sync-link's tables through ownership chaining;
- otherwise the triggers run as the user who installed them (`WITH EXECUTE AS SELF`). **Do not drop
  that user while tracking is installed**: SQL Server would then refuse every write to the tracked
  tables. Remove the tracking first.

| Native type | Sync type |
|---|---|
| `bit` | `bool` |
| `tinyint`, `smallint`, `int` | `int32` |
| `bigint` | `int64` |
| `decimal(p,s)`, `numeric(p,s)` | `decimal` |
| `money`, `smallmoney` | `decimal(19,4)`, `decimal(10,4)` |
| `real`, `float` | `float` |
| `char(n)`, `varchar(n)`, `nchar(n)`, `nvarchar(n)`, `sysname` | `string(n)` |
| `varchar(max)`, `nvarchar(max)`, `text`, `ntext`, `xml` | `text` |
| `date` | `date` |
| `datetime`, `datetime2`, `smalldatetime`, `datetimeoffset` | `datetime` |
| `time` | `time` |
| `uniqueidentifier` | `guid` |
| `binary`, `varbinary`, `image`, `rowversion` | `binary` |
| `sql_variant`, `hierarchyid`, spatial types, ... | unsupported |

`IDENTITY` columns, and columns with a default such as `NEWID()` or `NEWSEQUENTIALID()`, are assigned
by the database. Computed columns are read-only. Decimals are read exactly, as text (`24.90`), and
guids are sent as SQL Server writes them (upper case); keys from devices are compared the way the
column's collation compares them (often case-insensitive). `datetimeoffset` values are sent in UTC
(`2026-12-15T10:00:00Z`), the other date and time types as stored; date and time values from devices
are written in UTC (a `datetimeoffset` column gets the offset `+00:00`).

### Change tracking in SQL Server

**Change tracking** creates these objects; nothing else in the database is changed:

| Object | What it is |
|---|---|
| schema `sync_link` (`DB_META_SCHEMA`) | Holds everything below except the triggers. Created if missing; removed again by **Remove from the database** if sync-link created it and it is empty |
| `_sl_meta` | Installation id, the version of these objects, how far recorded deletes were pruned |
| `_sl_state` | The change counter |
| `_sl_tables` | The tracked tables |
| `_sl_log_seq`, `_sl_log_<table>` | What the triggers write: one row per changed row, not numbered yet |
| `_sl_track_<table>` | One row per changed row of the table: its key, the number of its last change, deleted or not, origin, time |
| trigger `_sl_trg_<table>` on the table | AFTER INSERT, UPDATE, DELETE (once per statement) |
| `_sl_batches`, `_sl_keys` | Results of the devices' change batches and keys given to rows inserted with temporary keys |

A table in a schema other than `dbo` has its schema in these names (`_sl_track_sales_orders`).
SQL Server's own *Change Tracking* and *Change Data Capture* are not used and need not be enabled.

- The triggers only append the changed keys to the table's log: they never wait for sync-link, and
  writers of different rows never wait for each other there (the log takes row locks only, and its
  numbers come from a sequence, so the applications' `@@IDENTITY` stays theirs). sync-link numbers the
  logged changes in the order they become visible (it skips rows of running transactions), each time
  before it reads changes, and moves them into the tracking table. So a device never misses a change
  of a long transaction that commits after newer ones.
- **Snapshot isolation is recommended.** Where the database allows it (`ALLOW_SNAPSHOT_ISOLATION ON`),
  sync-link reads changes in a snapshot and never waits for other transactions. Without it, reading
  a row that a running transaction changed waits for that transaction (at most 10 seconds; then the
  device retries later). sync-link never changes this setting: it is the database administrator's
  decision (`ALTER DATABASE erp SET ALLOW_SNAPSHOT_ISOLATION ON`).
- **`TRUNCATE TABLE` runs no triggers**, and neither do bulk loads (`bcp`, `BULK INSERT`,
  `SqlBulkCopy`) unless they ask for them (`FIRE_TRIGGERS`): devices do not see those rows change.
  After truncating or bulk loading a tracked table, **Repair** it in change tracking: devices load it again.
- **Applications whose `INSERT`/`UPDATE` use an `OUTPUT` clause without `INTO`** (Entity Framework
  Core 7 and newer does this when saving) fail on tables with triggers: SQL Server refuses that
  combination. Tell such applications that the table has a trigger (Entity Framework Core:
  `ToTable(t => t.HasTrigger("_sl_trg_customers"))`) before tracking it.
- sync-link's own writes carry the device they came from in the session context
  (`SESSION_CONTEXT(N'sync_link_origin')`) of its own connection, set for the time of its
  transaction only.
- Rows that sync-link changes for a device are locked (`UPDLOCK`) from reading them to the end of
  the batch. A batch waits at most 10 seconds for rows other transactions hold; then the device
  retries later. A change that an application's trigger refuses (`THROW`, `RAISERROR` and
  `ROLLBACK`) ends SQL Server's transaction: sync-link then applies the batch again without that
  change, which the device gets back as refused.
- Row filters and queries of the admin (previews, the user source) run in a transaction that is
  always rolled back, and may run 30 seconds at most. A row filter is one expression: it may not
  contain `;`, variables (`@x`) or unbalanced parentheses; its variables are bound as parameters.
- Installing, repairing and removing tracking each run in one transaction.
- A migration that drops and recreates a table loses its trigger: change tracking shows **Triggers
  missing**; **Repair** it. `ALTER TABLE` keeps it. A disabled trigger (`DISABLE TRIGGER`) is shown as
  **Triggers missing** too.
- Dates written by `DEFAULT SYSDATETIME()` or `GETDATE()` in rows that devices insert are the
  server's local time, as for every other writer.

## Oracle

Oracle Database 19c or newer (tested with 23ai Free); sign-in with a database user and password.
sync-link uses the driver's thin mode: no Oracle Client needs to be installed.

```env
DB_TYPE=oracle
DB_HOST=db.example.lan
#DB_PORT=1521
DB_NAME=ERP              # the service name (not the SID)
DB_USER=sync_link
DB_PASSWORD=...
#DB_SSL=off              # on: TLS (tcps), the server's certificate is verified; no-verify: TLS without checking it
#DB_META_SCHEMA=         # a schema (user) for sync-link's objects; empty: the user's own schema
```

or the whole connection as one URL, `DB_URL=oracle://sync_link:...@db.example.lan:1521/ERP`, or as
an Oracle connect string (`DB_URL=db.example.lan:1521/ERP`, or a `(DESCRIPTION=...)` descriptor),
with `DB_USER` and `DB_PASSWORD` set as well.

The tables of every schema are shown, except Oracle's own schemas (`SYS`, `SYSTEM`, ...), sync-link's
objects, temporary, nested and external tables, and the tables behind materialized views. Lists show
a table without its schema when it belongs to the user sync-link signs in as, otherwise with it
(`sales.orders`).

**Names.** Oracle stores unquoted names in upper case (`CUSTOMERS`). sync-link shows such names in
lower case (`customers`), and a profile uses them that way; names created quoted in mixed case
(`"Order Lines"`) keep their case. Tables or columns created quoted in lower case (`"customers"`) are
not supported.

### The database user

Give sync-link a user of its own; its own schema holds sync-link's objects. It needs:

- `CREATE SESSION`;
- `SELECT` on the synchronized tables (and on tables their row filters read); `INSERT`, `UPDATE`,
  `DELETE` on the tables devices write to;
- for change tracking: `CREATE TABLE`, `CREATE SEQUENCE` and a quota on its tablespace for its own
  objects, and `CREATE ANY TRIGGER`, to create its triggers on the applications' tables (Oracle has no
  narrower privilege for a trigger on another schema's table).

```sql
CREATE USER sync_link IDENTIFIED BY "..." DEFAULT TABLESPACE users QUOTA 1G ON users;
GRANT CREATE SESSION, CREATE TABLE, CREATE SEQUENCE, CREATE ANY TRIGGER TO sync_link;
GRANT SELECT, INSERT, UPDATE, DELETE ON erp.customers TO sync_link;   -- each synchronized table
```

The triggers belong to sync-link's user and run with its rights: the other applications' users need
no rights on sync-link's objects. **Do not drop sync-link's user while tracking is installed**
(`DROP USER ... CASCADE` drops the triggers too, and devices then miss changes): remove the tracking
first.

When sync-link signs in as the owner of the tables, it needs `CREATE TRIGGER` instead of `CREATE ANY
TRIGGER`. `DB_META_SCHEMA` puts its objects in another, existing schema (sync-link never creates
users); that needs the `... ANY ...` privileges to create, change and drop tables, sequences and
triggers there, so a user of its own is simpler.

| Native type | Sync type |
|---|---|
| `NUMBER(p)` with *p* ≤ 9 | `int32` |
| `NUMBER(p)` with *p* ≤ 18 | `int64` |
| `NUMBER(p)`, `NUMBER(p,s)`, `NUMBER`, `INTEGER` | `decimal` |
| `FLOAT`, `BINARY_FLOAT`, `BINARY_DOUBLE` | `float` |
| `VARCHAR2(n)`, `NVARCHAR2(n)`, `CHAR(n)`, `NCHAR(n)` | `string(n)` |
| `CLOB`, `NCLOB`, `LONG` | `text` |
| `DATE`, `TIMESTAMP`, `TIMESTAMP WITH (LOCAL) TIME ZONE` | `datetime` |
| `RAW(n)`, `BLOB`, `LONG RAW` | `binary` |
| `BOOLEAN` (23ai) | `bool` |
| `INTERVAL`, `XMLTYPE`, `JSON`, `ROWID`, object and spatial types, ... | unsupported |

- Identity columns (`GENERATED ... AS IDENTITY`) and columns with a default (`SYS_GUID()`) are
  assigned by the database; virtual columns are read-only. A boolean flag kept in `NUMBER(1)` is an
  `int32`: give it the sync type you want in the profile.
- Oracle stores an **empty string as `NULL`**: a device that writes `''` gets `null` back.
- A `DATE` has a time of day: it is synchronized as `datetime` (`2026-12-15T00:00:00`). A device's
  `date` value written into a `DATE` column gets the time 00:00.
- Decimals are read exactly, as text (`24.90`). `TIMESTAMP WITH (LOCAL) TIME ZONE` values are sent
  in UTC (`2026-12-15T10:00:00Z`), the other date and time types as stored; date and time values from
  devices are written in UTC.
- Defaults such as `LOCALTIMESTAMP` and `CURRENT_DATE` in rows that devices insert use the time zone of
  sync-link's session, which is the time zone of the sync-link server (UTC in the Docker image; set
  `TZ` to change it); `SYSDATE` and `SYSTIMESTAMP` use the database server's.

### Change tracking in Oracle

**Change tracking** creates these objects in sync-link's schema; nothing else in the database is
changed:

| Object | What it is |
|---|---|
| `_sl_meta` | Installation id, the version of these objects, how far recorded deletes were pruned |
| `_sl_state` | The change counter |
| `_sl_tables` | The tracked tables |
| `_sl_log_seq`, `_sl_log_<table>` | What the triggers write: one row per changed row, not numbered yet |
| `_sl_track_<table>` | One row per changed row of the table: its key, the number of its last change, deleted or not, origin, time |
| trigger `_sl_trg_<table>` on the table | AFTER INSERT, UPDATE, DELETE (a compound trigger) |
| `_sl_origin` | A global temporary table: the device sync-link's own transaction writes for |
| `_sl_batches`, `_sl_keys`, `_sl_locks` | Results of the devices' change batches, keys given to rows inserted with temporary keys, and rows sync-link locks to apply one batch at a time |

A table of another schema has its schema in these names (`_sl_track_sales_orders`). Oracle's own
features (Flashback, GoldenGate, Change Data Capture) are not used and need not be enabled.

- The triggers only append the changed keys to the table's log: they never wait for sync-link, and
  writers never wait for each other there. sync-link numbers the logged changes in the order they
  become visible (Oracle shows no running transaction's rows), each time before it reads changes,
  and moves them into the tracking table. So a device never misses a change of a long transaction
  that commits after newer ones. Reading never waits for other transactions.
- **Not seen by the triggers:** `TRUNCATE`, partition operations (`ALTER TABLE ... DROP/TRUNCATE/
  EXCHANGE PARTITION`), direct-path loads that skip triggers, and changes made while the trigger is
  disabled. After such a change, **Repair** the table in change tracking: devices load it again.
- **A trigger that no longer compiles blocks every write to its table** (Oracle refuses writes to a
  table whose trigger is invalid). Oracle recompiles the trigger by itself after most changes of the
  table; but before renaming or dropping a **key column** of a tracked table, remove the table from
  change tracking, and track it again afterwards.
- DDL in Oracle commits at once: installing, repairing and removing tracking are not one
  transaction. sync-link does them in an order that leaves no half-installed trigger behind, and an
  interrupted install is finished by installing again (**Repair**).
- sync-link's own writes carry the device they came from in a global temporary table of its own
  transaction (`_sl_origin`, emptied at commit).
- Rows that sync-link changes for a device are locked (`SELECT ... FOR UPDATE`) from reading them to
  the end of the batch. A batch waits at most 10 seconds for rows other transactions hold; then the
  device retries later. A change that the database or an application's trigger refuses
  (`RAISE_APPLICATION_ERROR`) is undone alone (a savepoint), and the device gets it back as refused.
- Row filters and queries of the admin (previews, the user source) run in a transaction that is always rolled back,
  and may run 30 seconds at most. A row filter is one expression: it may not contain `;`, bind
  variables (`:x`) or unbalanced parentheses; its variables are bound as parameters.
- A migration that drops and recreates a table drops its trigger: change tracking shows **Triggers
  missing**; **Repair** it. A disabled trigger (`ALTER TRIGGER ... DISABLE`) is shown as **Triggers
  missing** too.
