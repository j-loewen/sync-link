# Device protocol

The contract between the sync-link server and the client libraries. The zod schemas in
`packages/protocol` are the reference; this page describes the protocol language-neutrally for
client libraries in other languages (.NET, ...).

The protocol may only grow: old clients meet new servers and the other way round.

## Transport

HTTP + JSON on the sync port (container port 3001). Errors have the shape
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

Handshake, push, pull and live notifications follow in milestones 7–9 (see [roadmap.md](roadmap.md)).

## Device schema

What a device database holds is published from the user's sync profile as numbered versions. The
handshake (coming with the pull protocol) tells a device which operations take it from its version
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
  ]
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
- Names on the device are plain identifiers (`[A-Za-z_][A-Za-z0-9_]*`) and never start with `_sl_`:
  that prefix is the client libraries' own (outbox, cursors, ...). Names are unique ignoring case.

### Operations

Applied in order; each names tables and columns as they are at that point.

| `op` | Fields | Meaning |
|---|---|---|
| `createTable` | `table` (a table as above) | Create it |
| `dropTable` | `table` | Drop it with its rows |
| `renameTable` | `table`, `to` | Rename; rows stay |
| `alterTable` | `table`, `direction`, `serverAssignedKey` | New table settings |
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
