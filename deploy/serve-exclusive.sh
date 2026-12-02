#!/bin/sh
set -eu

database=${DB_PATH:-/data/vw.db}
if [ "$database" = ":memory:" ]; then
    exec node dist/server.js
fi

# Startup recovery assumes the previous app has stopped. Keep an OS lock
# beside the database for the whole life of the service, including shutdown.
mkdir -p -- "${DATA_DIR:-/data}"
database=$(realpath -- "$database")
exec 9>>"$database.service.lock"
if ! flock --nonblock 9; then
    printf '%s\n' 'ViewportWitness startup refused: another service owns this database. Stop it before retrying.' >&2
    exit 75
fi

exec node dist/server.js
