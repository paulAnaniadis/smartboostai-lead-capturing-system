#!/usr/bin/env bash
# Starts a throwaway Postgres, applies the intake migrations and runs the database tests.
# Usage: hubspot-intake/scripts/test-db.sh   (needs Postgres 15+ binaries and node)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
WORK="$(mktemp -d)"
PORT="${PGPORT_TEST:-54339}"
RUN_AS=""
if [ "$(id -u)" = "0" ]; then
  chown -R postgres "$WORK"
  RUN_AS="runuser -u postgres --"
fi
cleanup() { $RUN_AS "$PGBIN/pg_ctl" -D "$WORK/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

$RUN_AS "$PGBIN/initdb" -D "$WORK/data" -U postgres -A trust >/dev/null
$RUN_AS "$PGBIN/pg_ctl" -D "$WORK/data" -o "-p $PORT -k $WORK -c listen_addresses=''" -l "$WORK/log" -w start >/dev/null

export DATABASE_URL="postgresql://postgres@localhost/postgres?host=$WORK&port=$PORT"
for f in "$ROOT"/migrations/*.sql; do
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -f "$f" >/dev/null
done
echo "intake migrations applied"
if [ "${1:-}" = "--shell" ]; then
  echo "DATABASE_URL=$DATABASE_URL"; bash
else
  node --test "$ROOT"/tests/*.test.mjs
fi
