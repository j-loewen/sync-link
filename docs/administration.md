# Administration

## First start

Open the admin web UI (`http://<host>:8090` with the default compose file). As long as no admin
account exists, it shows **Set up sync-link**: choose a username (default `admin`) and a password.
That account is the only one that can use the web UI; the setup page closes for good once it exists.

Do this right after starting the container: until then, anyone who can reach the admin port could
create the admin account. Keep the admin port off the public internet (firewall, VPN or a reverse
proxy with its own sign-in); only the sync port needs to be reachable by devices. A reverse proxy in front of the sync port
must pass WebSocket upgrades (devices keep a live connection open on `/sync/v1/live`).

## Signing in

Sessions last `SESSION_DAYS` (default 7) and are extended while you use the web UI. Ten failed
attempts per minute and address are allowed; then sign-in waits a minute. Failed attempts are logged.

**Change password**: account menu (top right) → *Change password*. All other browsers signed in
with the account are signed out.

## Forgotten admin password

On the Docker host:

```sh
docker exec -u 1000:1000 sync-link node index.js reset-admin-password
```

It prints a new random password and signs out every session of the admin account. Sign in with it
and change it. (`-u` with your `PUID:PGID` keeps the database files owned by the user the server runs as.)

## Sync users

**Users** in the web UI are the people whose devices synchronize. They sign in from the app only,
never to the web UI. A disabled user's devices can neither sign in nor synchronize.

### Variables

**Users → Variables** defines the variables every user has a value for, for example `region_id`
(number) or `team` (text). Sync profiles use them in row filters as `{{user.region_id}}`; besides
them, `{{user.id}}`, `{{user.username}}` and `{{user.displayName}}` are always available. A value
can stay unset. Removing a variable, or changing its type, deletes the values that no longer fit.

### User source

**Users → User source** takes the users from another application's table instead of typing them
in. Enter one read-only `SELECT` on the target database. Its columns, by name (case ignored;
rename with `AS`), are:

| Column | |
|---|---|
| `username` | Required. What users type to sign in (1–64 characters, e-mail addresses are fine). |
| `password_hash` | Required. bcrypt (`$2a$`/`$2b$`/`$2y$`), argon2 (`$argon2id$`, ...) or SHA-256 as 64 hex digits. |
| `password_salt` | Optional, for SHA-256 only: the hash is then SHA-256 of salt + password. |
| `display_name` | Optional. |
| `enabled` | Optional: 1/0, true/false, yes/no. Missing or NULL: enabled. |
| *a user variable's name* | Fills that variable, converted to its type (a value that does not fit stays unset). |

Other columns are ignored. With the sample database:

```sql
SELECT login AS username, password_hash, full_name AS display_name,
       active AS enabled, region_id
FROM technicians
```

**Test query** shows what would be imported, without the password hashes, and what is wrong.
**Save and refresh** imports the users. They are refreshed again on a timer (every 15 minutes by
default), with **Refresh now**, and when a sign-in fails (at most every 30 seconds), so a new user
or a changed password works right away. Sign-ins and syncs use the imported copy, so devices keep
working while the database is down.

- Imported users are marked *external*. Name, password, status and variables come from the source;
  only their sync profile is set in sync-link. New ones get the profile chosen under **Profile of
  new users**.
- A user the query no longer returns is **disabled**, not deleted: devices, profile and history
  stay. If the query returns them again, they are enabled again. You can delete a disabled user,
  but if the source still returns them, they come back with the next refresh (without devices).
- A refresh changes **nothing** when the query fails, misses a required column, returns more
  than 50,000 rows or suddenly returns no rows at all. A broken query or an emptied table must
  not lock everyone out. The page shows the error until a refresh works again.
- A local user with the same name wins: that source row is skipped.
- Turning the source off disables all imported users.
- Changed values and profiles reach the users' devices at once (live notifications), and disabled
  users are disconnected.

The query runs with sync-link's database account. Give that account read access to the table, but
keep the query to the columns sync-link needs.

## Sync profiles

A **sync profile** says what a user's devices get: which tables and columns, which rows, and which
changes they may send back. Every user has at most one profile; set it on the user's page or with
the pencil next to the profile's name (**Edit profile**: name, description and users, saved at once).
A user without a profile synchronizes nothing.

For each table of a profile:

- **Name on the device**: the table and column names in the device database (letters, digits and
  underscore). They default to the names in the server database.
- **Direction**: *Server → device* (devices only read), *Device → server* (devices only send, for
  example captured readings) or *Both ways*.
- **Columns** and their **mode**, which can narrow the table's direction for one column, never widen it:
  - *As the table* follows the direction.
  - *Read-only on the device*: the server sends it, devices may not change it (prices, a status set by
    another application). Such a column can never conflict.
  - *Device only sends*: the server never overwrites it on the device (a note typed on site).
  - *Both ways*.
- **Conflict policy**, for when a device and the server changed the same column of the same row:
  *Server wins*, *Device wins*, *Last change wins* or *Decide manually*. A column can have a policy of
  its own; the table's policy also decides when a device deletes a row the server changed meanwhile.
  Changes of different columns of a row are never a conflict: both are kept. *Last change wins*
  compares the device's time of the change (corrected to the server's clock) with the row's last
  recorded change on the server (recorded by the database's triggers with the database server's
  clock; sync-link measures how far that clock is off and corrects it too).
- **Deleted rows**: whether devices get rows marked as deleted, and whether a row a device deletes is
  removed or only marked, see [Soft delete](#soft-delete).
- **Row filter**: an SQL condition without `WHERE`, for example `region_id = {{user.region_id}}`.
  Variables are filled in per user and device and are always passed as parameters, never pasted into
  the SQL, so write them without quotes (`name = {{user.username}}`, not `'{{user.username}}'`).
  `{{device.id}}` is the id the app gave its installation when it signed in. A user variable that is
  not set is NULL: a filter comparing with it matches no rows. Subqueries work, for example
  `customer_id IN (SELECT id FROM customers WHERE region_id = {{user.region_id}})`. Empty means all rows.
  A row can also start or stop matching without changing itself: the customer above moves to another
  region, or the filter compares with the current date. Devices correct such rows with their next sync;
  connected devices are told within `LIVE_CHECK_SECONDS` (5 minutes unless set,
  [configuration.md](configuration.md)). This costs a query for the keys of the table's rows with every
  sync, so keep such filters fast (indexes on the columns they compare). Apps with an older client
  library notice these rows only when the row itself changes or the table is loaded again.
- **Values for rows inserted on a device**: for columns a device cannot set, a variable such as
  `{{user.id}}` or a fixed value.

The editor checks the profile against the server database while you edit it, the row filters
included (the database itself checks their SQL). **Errors** must be fixed before the profile can be
published: a table without a primary key, a missing column, an unknown variable, a filter the database
does not accept, a required column that a device cannot fill, ... **Warnings** point at things that
work but may not be meant, such as a reference to a table that is not in the profile.
Names on the device must not start with `_sl_`: the client libraries use them.

**Preview rows** (on each table) shows the rows a chosen user, and device if the filter uses
`{{device.id}}`, would get of the table as it is edited, with the values the variables got.

### Soft delete

Many applications never remove a row: they mark it as deleted, in a column like `delflag`. Set this
under **Database → Deleted rows**: turn **Soft delete** on and enter the **column** and the **value** that
means deleted (`delflag`, `1`). It then applies to every table of a sync profile that has the column,
whatever its direction (upper and lower case do not matter, and the column need not be synchronized):

- rows that have the value count as deleted: devices do not get them, whether a device or another
  application marked them. The row filter needs no condition for it. When the mark is taken back,
  devices get the row again;
- a row a device deletes gets the value instead of being removed;
- changes a device sends for a marked row are refused, as for a deleted row. A device that inserts a
  row with the key of a marked one brings it back.

Rows that belong to a marked row stay as they are: there is no `ON DELETE CASCADE` for a mark. The same
goes for filters that look into another table: `customer_id IN (SELECT id FROM customers)` also finds
marked customers.

**Settings → Deleted rows** of a table in the profile's editor changes it for that table: *As the database*
(the default), *Mark as deleted* with a column or value of its own, or *Remove*. For tables devices
only read these are called *Leave out deleted rows* and *Send all rows*. The column can hold
yes/no, a number or text; it cannot be part of the primary key or computed by the database. Dates
(`deleted_at`) are not supported.

Like everything in a profile, a changed setting takes effect when the profile is **published** again;
until then it shows **Unpublished changes**, and **Database** lists it. Devices load the tables concerned
again. An exported profile contains the settings of its tables, not the one of the database.

### Publishing

Devices never get the draft you edit, only **published versions**. **Save** the draft, then
**Publish**: it lists what devices on the latest version change in their database (new and removed
tables and columns, renames, changed columns) and which tables they load again (new tables and
columns, a changed filter or direction). Changing only a name on the device is a rename: the data
stays on the device. A profile with errors cannot be published; publishing a draft that gives exactly
the latest version creates none. Devices also get the references between the profile's tables (the
database's foreign keys), so a row inserted on a device can be referred to before it has its final
key. Versions published before references were sent have none: publish the profile once more (a
new version is created even with an unchanged draft).

The badges next to the profile's name show the latest version and **Unpublished changes** when the
draft differs from it. **⋯ → Version history** lists the versions with what each changed;
**Restore as draft** makes an old version the draft again, to publish it as a new version.
Versions are never changed or deleted, except with their profile.

### Exporting and importing

Profiles can be saved to a file, to move them to another sync-link server (from a test to a production
system, for example) or to keep a copy. **Export all** on **Sync profiles** takes every profile,
**⋯ → Export** on a profile's page only that one. The JSON file holds the **saved drafts** (tables,
columns, filters, name and description) and the definitions of the user variables they use. Users, the
variables' values and published versions are not in it.

**Import** reads such a file and shows its profiles before it changes anything. For each one choose:

- **Create**: a new profile. If its name is taken, it gets another one (*Field service (2)*).
- **Replace the existing draft** (when a profile with this name exists): its saved draft and description
  are overwritten. Its users and published versions stay.
- **Do not import**.

User variables that the imported profiles need and that are not defined yet are defined too; existing
ones stay as they are, also when their type differs. Set the variables' values for your users yourself.

Imported profiles are drafts: devices get nothing new until you **Publish**. Open the profile first: the
editor checks it against this server's database. Tables are found by schema and name, so a profile
made for `dbo.customers` on SQL Server does not find `customers` in SQLite.

## Change tracking

Devices only get changes that sync-link noticed. **Change tracking** lists every table of the
database with its state and the profiles that use it; tables of profiles must be **tracked**
(the profile editor warns about those that are not, and can track a table from its **Settings**
tab). **Track** installs triggers and a tracking table for it (see [databases.md](databases.md));
**Track n tables of profiles** does it for all tables of profiles that need it, and
**⋯ → Track n tables** on a profile's page for the tables of that profile.

- **Triggers missing** or **Key changed**: something changed the table (for example a migration of
  another application). Changes are not all noticed: **Repair** it. Devices then load the table again.
- **Table gone**: the table was dropped. **Stop tracking** removes its tracking table.
- **Stop tracking** removes the table's triggers and tracking table; for a table of a profile it asks
  first. **⋯ → Remove from the database** removes every `_sl_*` object.
- The **change counter** counts every recorded change. The **installation** id changes when the
  objects are removed and installed again; devices then load everything again.

### Pruning recorded deletes

A tracking table keeps one row per changed row; for a deleted row it is the only trace of the
delete, so devices learn about it. Once every device that still synchronizes has pulled a delete,
the row is no longer needed: every hour sync-link removes those (**Deletes kept** shows how many
each table has; **⋯ → Prune recorded deletes now** does it at once).

"Every device that still synchronizes" means the devices that synchronized a profile within
`TRACKING_KEEP_DAYS` (30 by default) and are not blocked. One device that stays away does not
keep deletes forever: when it comes back after more than `TRACKING_KEEP_DAYS`, it loads its
tables again instead of pulling changes. Nothing is lost either way.

## Conflicts

Conflicts with the policy *Decide manually* wait on **Conflicts** (the number in the navigation
counts the open ones). Each shows the row, the column, its value before, the server's value and
the device's. The row keeps the server's value meanwhile, and devices hold that value too.

- **Keep server value** / **Keep row**: nothing changes.
- **Use device value** / **Delete row**: the device's value is written now (or the row deleted, or marked as deleted with [soft delete](#soft-delete)).
  Every device gets the change, the one that made it too.

Conflicts settled by the other policies are not listed: the device's sync result tells the app.

## Devices

A device appears once it signs in with a user's credentials; every app installation is a device
of its own. **Devices** lists all of them, and each user's page lists theirs.

- **Block**: the device is refused at once, also when it signs in again, until it is unblocked.
  Use it for a lost or stolen device.
- **Revoke**: the device is signed out; it can sign in again with the user's password. Changes it
  has not sent yet stay on the device.

**Last sync** is when the device last synchronized; its tooltip shows the profile version it is on.
Devices move to the latest published version of their user's profile when they synchronize next, and
load again only the tables whose rows changed for them: a new table or column, another filter, other
values of the user's variables, a repaired tracking. Assigning another profile makes them start over.

Changing a user's password does not sign out their devices; revoke them if needed.

The dot before a device's name is green while it is **connected live** (it is told at once about
new changes). A red warning sign in **Status** means its latest request failed; the tooltip says
why, a click opens its entries in the sync log.

## Dashboard

The **Dashboard** lists what needs attention now: the database cannot be used, tables devices get
are not tracked, the user source fails, conflicts wait for a decision, devices had failed requests in
the last 24 hours. Below it are the numbers of the last 24 hours (devices online and synchronized,
syncs, pushes, pulled changes, failed requests including failed sign-ins) and the conflicts waiting
for a decision.
Until the first device has signed in, **Getting started** shows the steps to the first sync (database,
sync users, a published profile, a device), checks those that are done and links to their pages.

Further down:

- **Recent syncs**: the 8 devices that synchronized last, with their user, the profile version they
  run (orange when a newer one is published), a green dot for devices connected live and whether
  their latest request failed.
- **Recent errors**: the 5 latest failed requests of devices, failed sign-ins included.
- **Database**: its state, how many tables are tracked (and need a repair), the change counter and
  the latest recorded change.
- **Sync profiles**: each profile that has users, its published version and how many of its users'
  devices run it already: devices move to a new version when they synchronize next.

## Sync log

**Sync log** shows what devices did, newest first: sign-ins (also failed ones, with the username
typed and the address), sync starts with the profile version and the tables loaded again, every
table loaded, pulls that brought changes, sent changes with what became of them, and every failed
request with its error. Filter it by device, by kind, or to failures only. Pulls that found nothing
new are not logged. A "handshake_required" answer is part of the protocol (the device starts its
sync again) and not counted as a failure.

Entries are kept for `SYNC_LOG_DAYS` (30 by default).
