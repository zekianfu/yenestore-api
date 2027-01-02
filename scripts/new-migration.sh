#!/bin/bash
# Makes the marketplace migration again while it is being built (it is not applied anywhere yet
# except in this copy's own test database). Removed once the round is finished.
set -e
cd "$(dirname "$0")/.."
PORT="${TEST_DB_PORT:-5441}"
export DATABASE_URL="postgres://yene:yene-local-only@127.0.0.1:$PORT/yenestore_test"
rm -f src/db/migrations/0043_market.sql src/db/migrations/meta/0043_snapshot.json
python3 - <<'E'
import json
p='src/db/migrations/meta/_journal.json'; j=json.load(open(p))
j['entries']=[e for e in j['entries'] if e['idx']<43]; json.dump(j,open(p,'w'),indent=2)
E
npx drizzle-kit generate --name market | tail -3
python3 - <<'E'
p='src/db/migrations/0043_market.sql'; s=open(p).read()
head="""-- Waits at most 10 seconds for a busy table, then fails whole (and is tried again), so orders never queue behind it.
SET LOCAL lock_timeout = '10s';--> statement-breakpoint
"""
tail=open('scripts/market-extra.sql').read()
open(p,'w').write(head+s.rstrip()+'--> statement-breakpoint\n'+tail)
E
psql() { docker exec -i "$(docker ps -q --filter "publish=$PORT")" psql -U yene "$@"; }
psql -d postgres -q -c "drop database if exists yenestore_test with (force)" -c "create database yenestore_test"
