#!/bin/bash
# usage: replay.sh <db> <migrations-dir> [extra.sql ...]
set -u
DB=$1; DIR=$2; shift 2
P="psql -h /tmp -p 54329 -U postgres"
$P -q -c "drop database if exists $DB" && $P -q -c "create database $DB" || exit 1
$P -d $DB -q -v ON_ERROR_STOP=1 -f "$(dirname "$0")/supabase-local-stub.sql" 2>/dev/null || { echo stub-fail; exit 1; }
n=0
for f in "$DIR"/*.sql "$@"; do
  sed -E 's/^create extension if not exists (pg_cron|pg_net)[^;]*;/-- stubbed \1/I' "$f" > /tmp/replay_one.sql
  if ! $P -d $DB -q -v ON_ERROR_STOP=1 -1 -f /tmp/replay_one.sql > /tmp/replay.out 2>&1; then echo "FAIL $f"; grep -m3 -E "ERROR|LINE" /tmp/replay.out; exit 1; fi
  n=$((n+1))
done
echo "applied=$n"
