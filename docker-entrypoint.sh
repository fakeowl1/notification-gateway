#!/bin/sh
set -eu

if [ -n "${DATABASE_URL:-}" ]; then
  node dist/migrate.js
fi

exec "$@"
