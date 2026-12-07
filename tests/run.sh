#!/bin/bash
# Runs the schema + behaviour tests against a throwaway local Postgres 16.
set -e
D=$(mktemp -d); BIN=/usr/lib/postgresql/16/bin
$BIN/initdb -D $D -U postgres -A trust >/dev/null
$BIN/pg_ctl -D $D -o "-k $D -p 55432 -c listen_addresses=''" -l $D/log start >/dev/null
trap "$BIN/pg_ctl -D $D stop -m immediate >/dev/null" EXIT
P="psql -h $D -p 55432 -U postgres -v ON_ERROR_STOP=1 -q"
$P -f "$(dirname $0)/stubs.sql"
grep -v 'create extension' "$(dirname $0)/../supabase/schema.sql" | $P
grep -v 'create extension' "$(dirname $0)/../supabase/schema.sql" | $P   # re-run must be safe
$P -f "$(dirname $0)/behaviour.sql"
echo "ALL TESTS PASSED"
