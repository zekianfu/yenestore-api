#!/bin/sh
# Recreates the SEPARATE local load-test database yenestore_perf and fills it (R4).
# Never touches yenestore (dev) or yenestore_test.
set -eu
cd "$(dirname "$0")/../.."
C=yenestore-postgres-1
PERF_URL=$(python3 -I -c "
for l in open('.env'):
    if l.startswith('DATABASE_URL='): print(l.split('=',1)[1].strip().rsplit('/',1)[0] + '/yenestore_perf')")
# Only this machine's database server, and only the perf database on it.
case "$PERF_URL" in
  postgres://*@127.0.0.1:*/yenestore_perf | postgres://*@localhost:*/yenestore_perf | postgresql://*@127.0.0.1:*/yenestore_perf | postgresql://*@localhost:*/yenestore_perf) ;;
  *) echo "refusing: perf database on this machine only"; exit 1 ;;
esac
docker exec $C psql -U yene -d postgres -q -c "drop database if exists yenestore_perf" -c "create database yenestore_perf"
DATABASE_URL="$PERF_URL" npx tsx scripts/migrate.ts
docker exec -i $C psql -U yene -d yenestore_perf -q < scripts/perf/seed-perf.sql
