# Administration

## First start

Open the admin web UI (`http://<host>:8090` with the default compose file). As long as no admin
account exists, it shows **Set up sync-link**: choose a username (default `admin`) and a password.
That account is the only one that can use the web UI; the setup page closes for good once it exists.

Do this right after starting the container: until then, anyone who can reach the admin port could
create the admin account. Keep the admin port off the public internet (firewall, VPN or a reverse
proxy with its own sign-in); only the sync port needs to be reachable by devices.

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

## Devices

A device appears once it signs in with a user's credentials; every app installation is a device
of its own. **Devices** lists all of them, and each user's page lists theirs.

- **Block**: the device is refused at once, also when it signs in again, until it is unblocked.
  Use it for a lost or stolen device.
- **Revoke**: the device is signed out; it can sign in again with the user's password. Changes it
  has not sent yet stay on the device.

Changing a user's password does not sign out their devices; revoke them if needed.
