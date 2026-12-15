#!/bin/sh
# Starts as root only to make the data volume writable, then runs the server as PUID:PGID
# (default: the image's "node" user, 1000:1000). Do not use compose's `user:` instead: started as
# a non-root user, nothing can fix the owner of a fresh bind mount (Docker creates it as root).
set -e
DATA_DIR="${DATA_DIR:-/data}"
PUID="${PUID:-$(id -u node)}"
PGID="${PGID:-$(id -g node)}"

if [ "$(id -u)" != "0" ]; then
  # Started with `user:`; the server explains it if it cannot write to DATA_DIR.
  exec "$@"
fi

case "$PUID$PGID" in
  *[!0-9]*) echo "sync-link: ERROR: PUID and PGID must be numbers (got \"$PUID\" and \"$PGID\")"; exit 1 ;;
esac
if [ "$PUID" = "0" ]; then
  echo "sync-link: ERROR: PUID=0 would run the server as root; use an unprivileged user id"
  exit 1
fi

mkdir -p "$DATA_DIR"
# Anything in it not owned by PUID:PGID (a fresh bind mount is root's; so are files written by a
# `docker exec` without `-u`) gets handed over.
if [ -n "$(find "$DATA_DIR" \( ! -user "$PUID" -o ! -group "$PGID" \) -print 2>/dev/null | head -n 1)" ]; then
  echo "sync-link: giving $DATA_DIR to $PUID:$PGID"
  chown -R "$PUID:$PGID" "$DATA_DIR" || echo "sync-link: WARNING: could not change the owner of $DATA_DIR"
fi
if ! su-exec "$PUID:$PGID" test -w "$DATA_DIR"; then
  echo "sync-link: ERROR: user $PUID:$PGID cannot write to $DATA_DIR, also after changing its owner." \
    "The mounted folder ignores ownership changes (network share, NAS or SELinux?)." \
    "Mount a local folder, or make it writable for $PUID:$PGID. Details: $(ls -ldn "$DATA_DIR")"
  exit 1
fi
exec su-exec "$PUID:$PGID" "$@"
