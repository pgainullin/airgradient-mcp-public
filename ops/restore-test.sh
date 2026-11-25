#!/bin/sh
# Restore test: loads a backup into a throwaway local D1 and checks it is complete and consistent.
#   ops/restore-test.sh <backup.sql.gz> [prod|dev]
# With the env argument, also compares row counts with the live database (expect small differences
# for tables written since the backup).
set -eu
BACKUP=${1:?usage: restore-test.sh <backup.sql.gz> [env]}
ENV=${2:-}
cd "$(dirname "$0")/../worker"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
gunzip -c "$BACKUP" > "$WORK/restore.sql"

npx wrangler d1 execute DB --local --persist-to "$WORK/state" --file "$WORK/restore.sql" >/dev/null
Q="SELECT (SELECT count(*) FROM monitors) AS monitors, (SELECT count(*) FROM readings) AS readings,
          (SELECT count(*) FROM readings_hourly) AS hourly, (SELECT count(*) FROM principals) AS principals,
          (SELECT count(*) FROM grants) AS grants, (SELECT max(measured_at_utc) FROM readings) AS newest_reading"
echo "restored copy:"
npx wrangler d1 execute DB --local --persist-to "$WORK/state" --json --command "$Q" | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["results"][0])'
# D1 does not permit integrity_check; quick_check and foreign_key_check are allowed.
npx wrangler d1 execute DB --local --persist-to "$WORK/state" --json --command "PRAGMA quick_check" \
  | python3 -c 'import json,sys; v=json.load(sys.stdin)[0]["results"][0]["quick_check"]; print("quick_check:", v); sys.exit(v != "ok")'
npx wrangler d1 execute DB --local --persist-to "$WORK/state" --json --command "PRAGMA foreign_key_check" \
  | python3 -c 'import json,sys; r=json.load(sys.stdin)[0]["results"]; print("foreign_key_check:", "ok" if not r else r); sys.exit(bool(r))'
if [ -n "$ENV" ]; then
  echo "live $ENV:"
  node scripts/wrangler.mjs d1 execute DB --remote --env "$ENV" --json --command "$Q" | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["results"][0])'
fi
