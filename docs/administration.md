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
