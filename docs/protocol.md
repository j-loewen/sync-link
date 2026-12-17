# Device protocol

The contract between the sync-link server and the client libraries. The zod schemas in
`packages/protocol` are the reference; this page describes the protocol language-neutrally for
client libraries in other languages (.NET, ...).

The protocol may only grow: old clients meet new servers and the other way round.

## Transport

HTTP + JSON on the sync port (container port 3001), plus an optional WebSocket that tells devices
when to sync ([Live notifications](#live-notifications)). Errors have the shape
`{ "error": "<code>", "message": "<English text>", "details"?: ... }`.

## GET /sync/health

```json
{ "ok": true, "app": "sync-link", "protocolVersions": [1] }
```

A client checks `app` and that one of `protocolVersions` is a version it speaks.

## Signing in

Device endpoints live under `/sync/v1`. A device signs in once with its user's credentials and gets
a **device token**. It sends the token with every other request:

```
Authorization: Bearer <token>
```

Apps in a browser or WebView (Cordova) call the sync port from another origin: it answers CORS
preflights and allows the origins of `SYNC_CORS_ORIGINS` (any by default), without credentials.
The token travels in the header, never in a cookie.

Tokens do not expire: devices may be offline for weeks. The admin can **revoke** a device (the
token stops working; signing in again works) or **block** it (refused, also when signing in again).

### POST /sync/v1/login

```json
{
  "username": "anna",
  "password": "…",
  "deviceId": "3f2a…",
  "deviceName": "Anna's tablet",
  "platform": "android",
  "clientVersion": "1.0.0"
}
```

- `deviceId`: a stable id of this app installation, generated once by the client library (a UUID)
  and stored with its local database. Signing in again with the same id updates the device and
  replaces its token; the old token stops working.
- `platform`, `clientVersion`: optional, shown to the admin.

Answer `200`:

```json
{
  "token": "…",
  "device": { "id": "…", "name": "Anna's tablet" },
  "user": { "id": "…", "username": "anna", "displayName": "Anna Berg" }
}
```

Store the token like a password. Errors: `401 wrong_login`, `403 user_disabled`,
`403 device_blocked`, `429 rate_limited` (10 attempts per minute per address and username).

### GET /sync/v1/me

Checks the token; answers `{ "device": {…}, "user": {…} }` as above.

### POST /sync/v1/logout

Signs the device out (`204`); its token stops working.

### Token errors (every endpoint except login)

| Status | `error` | Meaning | What the client does |
|---|---|---|---|
| 401 | `invalid_token` | No, unknown or revoked token | Ask the user to sign in again; keep unsent local changes |
| 403 | `device_blocked` | The admin blocked this device | Stop syncing; tell the user |
| 403 | `user_disabled` | The admin disabled the user | Stop syncing; tell the user |

Forget only the token the refused request carried: a sync that began before the user signed in again
must not sign out the new session when its old token is refused.

## Device schema

What a device database holds is published from the user's sync profile as numbered versions. The
handshake ([Getting data](#getting-data)) tells a device which operations take it from its version
to the current one. Types: `packages/protocol/src/schema.ts`.

### Tables and columns

```json
{
  "name": "work_orders",
  "direction": "twoWay",
  "primaryKey": ["id"],
  "serverAssignedKey": false,
  "columns": [
    { "name": "id", "type": { "kind": "guid" }, "nullable": false, "required": false, "direction": "twoWay" },
    { "name": "status", "type": { "kind": "string", "maxLength": 20 }, "nullable": false, "required": false, "direction": "serverToClient" }
  ],
  "foreignKeys": [{ "columns": ["customer_id"], "refTable": "customers", "refColumns": ["id"] }]
}
```

- `direction` (table and column): `serverToClient`, `clientToServer` or `twoWay`. A column's direction
  is its table's, narrowed by the admin: a client refuses local changes of `serverToClient` columns.
- `type`: a logical type (`logical-types.ts`); the client maps it to its database's type.
- `nullable`: the server's database allows NULL. `required`: a row inserted on the device must
  have a value (the server cannot fill it in). Clients should create every non-key column as nullable
  in their own database and check `required` themselves.
- `serverAssignedKey`: the server's database assigns the key; a row inserted on a device gets a
  temporary key and its final one when it is synchronized.
- `foreignKeys` (optional, missing = none): references to other tables of the device, between
  synchronized columns. When a row gets its final key, the device moves the references to it too.
- Names on the device are plain identifiers (`[A-Za-z_][A-Za-z0-9_]*`) and never start with `_sl_`:
  that prefix is the client libraries' own (outbox, cursors, ...). Names are unique ignoring case.

### Operations

Applied in order; each names tables and columns as they are at that point.

| `op` | Fields | Meaning |
|---|---|---|
| `createTable` | `table` (a table as above) | Create it |
| `dropTable` | `table` | Drop it with its rows |
| `renameTable` | `table`, `to` | Rename; rows stay |
| `alterTable` | `table`, `direction`, `serverAssignedKey`, `foreignKeys`? | New table settings (`foreignKeys` missing: unchanged) |
| `addColumn` | `table`, `column` | Add it (empty until the table is loaded again) |
| `dropColumn` | `table`, `column` | Drop it (never a key column) |
| `renameColumn` | `table`, `column`, `to` | Rename; values stay |
| `alterColumn` | `table`, `column` (new definition, same name) | Change type, nullability, direction |

Swapped names arrive as renames through temporary `_sl_tmp_<n>` names. A table whose primary key
changes is dropped and created again. Besides the operations, `resnapshot` lists the tables (names
after the operations) whose rows the device loads again.

A client that meets an `op` it does not know, or an operation that does not fit its database, drops
its synchronized tables and starts again from an empty schema; it pushes its pending changes first.
`packages/protocol/fixtures/schema-ops.json` holds conformance cases: applying `ops` to `from`
must give `to`.

## Getting data

A sync run is: **handshake**, **push** the local changes ([Sending changes](#sending-changes)),
apply the handshake, then a **snapshot** of every table the handshake lists in `resnapshot`, then
**pull** until `more` is false, then **check** the tables it lists in `verify`. Types: `packages/protocol/src/sync-data.ts`.

Every row arrives as its current state on the server, so receiving a row twice is harmless. The
server keeps no state about a device's progress: the device sends what it has with every handshake.
All are `POST` with a JSON body and the device token.

### The client contract

What a client stores, and when. Each numbered step is **one local transaction**: when the app is
killed or the connection breaks between two steps, the next sync continues correctly.

1. **Handshake** (nothing stored yet), then **push** the whole outbox with its `token`, in the
   names of the schema the device still has ([Sending changes](#sending-changes)). Stop the run if
   a push fails (network, 503): the batch is sent again next time.
2. With the outbox empty, in one transaction: if `reset`, drop every synchronized table; apply
   `ops`; store `profile` (as the schema reference), `installationId`, `cursor` and `token`; store
   the table hashes of `tables`, **except** those of the tables in `resnapshot` (forget their old ones).
3. For each table in `resnapshot`: request its pages with `/snapshot` and upsert the rows (each
   page may be its own transaction). After the last page, in one transaction: delete every row of
   the table that no page contained (unless it has unsent local changes) and store the table's
   hash from step 2.
4. **Pull** from the stored cursor: store each page's changes **and** its `cursor` in one
   transaction. Repeat while `more` is true.

5. **Check** the tables in `verify` ([Checking rows](#checking-rows)): a pull does not tell of rows
   that start or stop matching the filter without changing themselves. A client that skips this step
   works, but keeps or misses such rows until they change.

On `409 handshake_required` (from any of these requests) start again at step 1. A table whose
snapshot did not finish has no hash, so the next handshake lists it again.

Upserts set only the columns sent and keep the others (`clientToServer` columns are never sent).
A row with unsent local changes keeps the local values of the changed columns when the server's
row arrives (snapshot, pull); a row with an unsent insert or delete is left as it is.

### POST /sync/v1/handshake

```json
{
  "protocolVersion": 1,
  "schema": { "profileId": "…", "version": 3 },
  "installationId": "…",
  "cursor": 1234,
  "tables": { "customers": "<hash>", "work_orders": "<hash>" }
}
```

All but `protocolVersion` are what the last handshake answered (and the hashes of completed
snapshots); a new device sends `null` (`tables`: `{}`).

```json
{
  "serverTime": "2026-12-15T10:00:00.000Z",
  "profile": { "id": "…", "name": "Field service", "version": 4 },
  "reset": false,
  "ops": [ … ],
  "resnapshot": ["technicians"],
  "tables": { "customers": "<hash>", "technicians": "<hash>", "work_orders": "<hash>" },
  "verify": ["work_orders"],
  "installationId": "…",
  "cursor": 1234,
  "token": "…"
}
```

- `profile`: the latest published version of the user's profile. `null`: the user has none; the
  device keeps no synchronized tables.
- `reset`: the device's version cannot be continued (another profile, or the version is gone):
  drop all synchronized tables first; `ops` then build the schema from nothing.
- `ops`: [operations](#operations) from the device's version to `profile.version`.
- `resnapshot`: tables to load completely. A table is listed when it is new to the device, when
  the published version says so, or when its hash changed: its filter, the user's variable values
  in it, its columns, or its change tracking (installed, repaired) changed. Everything is listed
  when the device is new, after a `reset`, or when the server's database is another one
  (`installationId`) or was restored from a backup (the device's cursor is ahead of it), or when
  the device's cursor is older than the recorded deletes the server still keeps (it was away longer
  than `TRACKING_KEEP_DAYS`, see [administration.md](administration.md#pruning-recorded-deletes)).
  A `/pull` from such a cursor answers `409 handshake_required`.
- `tables`: every table the device gets rows of (direction `serverToClient` or `twoWay`) with its
  hash. Hashes are opaque.
- `verify`: tables whose filter reads other tables (a subquery, a function of the database) or the
  current time: [check their rows](#checking-rows) after pulling. Missing from older servers.
- `cursor`: continue pulling from here. Unchanged unless everything is loaded again.
- `token`: proves to the other requests that the device is on the current state.

### POST /sync/v1/snapshot

```json
{ "token": "…", "table": "customers", "after": null, "limit": 500 }
```
```json
{ "rows": [ { "id": 1, "name": "Bakery Miller", … } ], "next": "…" }
```

Rows in key order. Pass `next` as `after` for the next page; `next` is `null` on the last page.
`next` is opaque (it holds the key exactly as the database stores it). `limit`: 1–5000.

### POST /sync/v1/pull

```json
{ "token": "…", "cursor": 1234, "limit": 500 }
```
```json
{
  "changes": [
    { "table": "customers", "op": "upsert", "row": { "id": 1, "name": "Bakery Miller & Sons", … } },
    { "table": "customers", "op": "delete", "key": { "id": 2 } }
  ],
  "cursor": 1240,
  "more": false
}
```

Changes in the order they happened, at most `limit` of them. `delete` means the row is gone **or no
longer matches the device's filter**; a row that starts matching arrives as `upsert`. A device's own
changes (pushed through sync-link) are not sent back to it unless someone changed the row since.
`changes` may be empty while `more` is true: pull again.

### Checking rows

A filter such as `customer_id IN (SELECT id FROM customers WHERE …)` or `valid_to >= CURRENT_DATE`
gives a device other rows when a customer moves or a day passes. The rows themselves did not change,
so no pull tells of them. After pulling, a device therefore asks whether it holds the right rows of
the tables in `verify`, and corrects those it does not.

**POST /sync/v1/check**: which tables have other rows than the device.

```json
{ "token": "…", "tables": { "work_orders": "<state>", "technicians": null } }
```
```json
{ "changed": ["technicians"] }
```

A `state` stands for a set of keys. It comes from `/keys` and is opaque; `null` when the device has none.

**POST /sync/v1/keys**: the keys of all rows the device must hold of a table, in key order.

```json
{ "token": "…", "table": "technicians", "after": null, "state": null, "limit": 500 }
```
```json
{ "pages": [ { "after": null, "keys": [[1], [2], …] }, { "after": "…", "keys": [[731], …] } ], "next": "…", "state": "<state>" }
```

Every key is the list of its values in the order of the table's `primaryKey`. Each page has at most
`limit` keys, an answer has several pages. While `next` is not `null`, request more with
`after` = `next` and `state` = the `state` of this answer; the last answer's `state` stands for the
whole table. `/snapshot` with a page's `after` and the same `limit` gives that page's rows.

For each table in `changed`:

1. Get all its keys.
2. In one transaction: forget the table's stored state; delete the rows whose key is not listed
   (unless they have unsent local changes).
3. For each page with a key the device does not hold (and did not delete itself, unsent), request the
   page with `/snapshot` and upsert its rows, as in step 3 of the contract.
4. Store the new state **only if the table now holds exactly the listed keys**. Otherwise (unsent
   changes, or rows changed meanwhile) keep none: the next sync looks again.

The stored state must always stand for exactly the rows the table holds. Forget it, in the same
transaction, when a pull adds a row that was not there or removes one that was, when the result of a
pushed insert or delete arrives (or of an update with `row: null`), when the table is in
`resnapshot`, and for all tables on `reset` or any `ops`.

### Values

| Logical type | JSON |
|---|---|
| `string`, `text`, `date` | string (`date`: `YYYY-MM-DD`) |
| `datetime` | string, ISO 8601 with `T`, as stored (with or without offset) |
| `time` | string, `HH:MM:SS`, with a fraction (`.5`) only when there is one |
| `int32`, `float` | number |
| `int64` | number while it is a safe integer (±2^53), else a string of digits |
| `decimal` | string (exact, e.g. `"24.9"`) |
| `bool` | `true` / `false` |
| `guid` | lower-case string |
| `binary` | base64 string |

`null` is `null`. A value that does not fit its column's type (some databases store anything
anywhere) arrives as a string. A client that meets a type it does not know keeps its values as text.

### Errors

| Status | `error` | What the client does |
|---|---|---|
| 409 | `handshake_required` | Handshake again (the profile, the user's values or the tracking changed) |
| 400 | `protocol_unsupported` | `details.supported` lists the versions the server speaks |
| 400 | `unknown_table` | Snapshot of a table the device does not get: a client bug |
| 503 | `db_unavailable`, `db_not_configured` | The server's database is not usable: try again later |
| 503 | `profile_broken` | The published profile does not fit the database (the admin must fix it): try again later |

## Sending changes

Types: `packages/protocol/src/sync-push.ts`. The client keeps an **outbox** of local changes, in the
order they were made, and sends it in batches.

### The outbox

- **insert**: the new row with every column the device has. In a table with `serverAssignedKey`,
  give the row a **temporary key: a negative number**, unique per table on the device and **never
  used again** (the server remembers which row it became). The server answers with the real key;
  later changes (and references from other rows) may still use the temporary key: the server maps it.
- **update**: the row's key, the changed columns (`values`), and `base`: for each changed column,
  its value on the device **just before this change**. The server applies a device's changes in
  order, so a second change of a column starts where the first one left it (not a conflict).
- **delete**: the row's key, and `base`: the row as the device has it before the delete (its unsent
  changes included). A row whose insert is not sent yet is simply dropped from the outbox.
- `changedAt`: the device's time of the change (ISO 8601).
- A client refuses local changes of `serverToClient` columns and of key columns (delete the row and
  insert it with the new key instead).

### POST /sync/v1/push

```json
{
  "token": "…",
  "batchId": "8c0c…",
  "schema": { "profileId": "…", "version": 3 },
  "clientTime": "2026-12-15T10:00:00.000Z",
  "changes": [
    { "op": "insert", "table": "customers", "row": { "id": -1, "name": "Fresh", "region_id": 1 }, "changedAt": "…" },
    { "op": "update", "table": "customers", "key": { "id": 1 }, "values": { "email": "new@x" }, "base": { "email": "old@x" }, "changedAt": "…" },
    { "op": "delete", "table": "work_orders", "key": { "id": "6f1c…" }, "base": { … }, "changedAt": "…" }
  ]
}
```

- `token`: from the handshake of this run. `schema`: the version the changes were made on (the
  names in `changes` are of that version). At most 1000 changes per batch.
- `batchId`: chosen by the client, **stored with the batch before it is sent** (moving changes from
  the outbox to the batch is one local transaction). A batch is sent again with the **same id** until
  its response has been stored: the server applies each batch once and answers a repeated one with
  the results of then (`replayed: true`) and the rows as they are now.
- `clientTime`: the device's clock when sending. The server moves `changedAt` by the difference to
  its own clock, so "last change wins" compares times of one clock (the times the database recorded are
  moved onto that clock as well: a database server's clock may be off).

```json
{
  "replayed": false,
  "results": [
    { "status": "applied", "key": { "id": 4 }, "row": { "id": 4, "name": "Fresh", "region_id": 1, … } },
    { "status": "conflict", "conflicts": [{ "column": "email", "winner": "server" }], "row": { … } },
    { "status": "rejected", "reason": "db_error", "message": "FOREIGN KEY constraint failed", "row": { … } }
  ]
}
```

One result per change, in order. In one local transaction, the client stores every result and
removes the batch:

- `key`: the row's key on the server (server-assigned keys): move the local row and the unsent
  changes of it to this key, and the values of columns that refer to it (`foreignKeys`).
- `row` (tables the device gets rows of): **the row as the device must hold it now**: store it (it
  carries the server's values where the server won, read-only columns, values the database filled
  in); `null`: delete the local row (it was deleted, is not one of the device's rows, or the insert
  was refused). No `row`: the device gets no rows of this table.
- `status`: `applied`; `conflict` (applied, but `conflicts` lists columns both sides changed and
  who won: `server`, `device`, or `manual`: the server's value until the admin decides); `rejected`
  with a `reason`: `outside_filter`, `not_writable`, `row_deleted`, `invalid_value`, `key_change`,
  `unknown_table`, `db_error` (the database refused it; `message` says why). A rejected change is
  not sent again.
- `ignored`: columns the device may not change; their values were not used.

The device does not get its own changes back by pull (the results carry the rows), unless someone
changed the rows afterwards.

### How the server applies a change

The batch is one transaction of the server's database; each change is applied on its own (a
refused change does not stop the others).

- Names come from the version in `schema`; what a device may change, the filter, the policies and
  the insert defaults come from the **latest** version (by server table and column). A device on
  an old version therefore pushes before it applies the handshake's ops.
- The row must be one of the device's rows (filter) before an update or delete, and after an
  insert. An update may move a row out of the filter (it is then deleted on the device).
- **Update**, column by column: only the device changed it (server value = `base`) → the device's
  value; both changed it to the same value → nothing; both changed it differently → a conflict, which
  the column's policy decides: *serverWins*, *clientWins*, *lastWriteWins* (the later change; the
  server's time is the row's last recorded change; none recorded → the device's), *manual* (the
  server's value stays, the conflict waits for the admin). Columns only devices send
  (`clientToServer`) always take the device's value.
- **Insert** of a key the server has: an update without `base` (every difference is a conflict).
- **Delete** of a row the server changed since `base`: the table's policy decides; a delete of a
  row the server deleted already is `applied`. An update of a deleted row is `rejected`
  (`row_deleted`): the server's delete wins.
- Where the admin set up soft delete, the server marks the row instead of removing it, and a marked
  row does not exist for devices: everything above applies to it as to a deleted row. An **insert** of
  its key makes it the new row. Devices see no difference.
- Values are checked against their column's type and nullability (`invalid_value`).

| Status | `error` | What the client does |
|---|---|---|
| 409 | `handshake_required` | Handshake again, then push the same batch again |
| 503 | `db_unavailable`, `profile_broken` | Try again later, with the same batch |


## Live notifications

Optional. While a device is online it can keep a WebSocket open to be told when to sync, instead of
asking every few minutes. Messages are only a hint: the data still comes by the
[client contract](#the-client-contract). A missed message costs time but not data. A client
without live support simply syncs on a timer.

### GET /sync/v1/live (WebSocket)

On the sync port, `ws://` or `wss://` like the other endpoints. To sign in, use either way:

- `Authorization: Bearer <token>` with the upgrade request, or
- as the first message `{ "type": "auth", "token": "<token>" }`, within 10 seconds. Browsers
  (Cordova) cannot send headers with a WebSocket.

Messages are JSON text frames.

| From | Message | Meaning |
|---|---|---|
| server | `{ "type": "hello", "serverTime": "<ISO>", "protocolVersion": 1 }` | Signed in. **Sync now**: changes made while the device was not connected were not announced. |
| server | `{ "type": "sync", "reason": "changes" }` | Rows of the device's tables were changed by someone else (another application, another device, the admin), or a filter gives the device other rows now (see [Checking rows](#checking-rows); looked at every `LIVE_CHECK_SECONDS`, for devices that checked their rows on this connection). |
| server | `{ "type": "sync", "reason": "profile" }` | What the device gets changed: a new profile version, the user's values or profile, change tracking. |
| client | `{ "type": "ping" }` | Answered with `{ "type": "pong" }`. Use it to notice a dead connection where WebSocket pings are not visible (browsers). |

In both `sync` cases the client runs a normal sync. If a sync is already
running, run one more after it: don't run two at once. Notifications go to the device's tables as a
whole, without its filter, so a `sync` can find nothing new. A device is not told about its own
pushes.

The server sends WebSocket pings every 30 seconds and drops connections that do not answer. Each
device has one connection: a new one replaces the old one.

### Close codes

The close reason carries the error code (e.g. `device_blocked`).

| Code | Reason | What the client does |
|---|---|---|
| 4401 | `invalid_token` | Unknown or revoked token, or the device signed in again. Do not reconnect with this token; sign in again ([Token errors](#token-errors-every-endpoint-except-login)). |
| 4403 | `device_blocked`, `user_disabled` | Do not reconnect; tell the user. |
| 4408 | `auth_timeout` | No `auth` message in time. Reconnect, and send it right away. |
| 4409 | `replaced` | The device opened another connection. Do not reconnect from this one. |
| 4400 | `bad_message`, ... | A client bug. Reconnect with backoff. |
| 1001 | `shutting_down` | The server stops. Reconnect with backoff. |
| other / network | | Reconnect with backoff. |

**Reconnect with backoff:** wait 1 s, then double the wait each time up to about 60 s, with some
random jitter so devices do not all come back at once. Reset the wait after a `hello`. After each
`hello` the client syncs, so nothing is lost while the device was away.

Reverse proxies must pass WebSocket upgrades on `/sync/v1/live` (nginx: `proxy_http_version 1.1`
and the `Upgrade`/`Connection` headers) and allow idle connections longer than the 30-second ping.
