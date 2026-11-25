# Operations

## Access control

| Task | Command (`npm run admin -- --env prod ...` from `worker/`) | Takes effect |
|---|---|---|
| Allow a person | MCP `invite_user(email, monitor_ids)` as an admin (also re-enables or extends an existing account), or `human add <idp-subject> --email <e>` then `grant <subject> <monitor>` | their next sign-in with that email |
| Make someone an admin | `principal admin <subject>` (humans only); admin tools need an `air:admin` token: they tick "Also let it manage access" on the consent page when connecting | their next sign-in (reconnect the client) |
| Remove a person | MCP `revoke_user(email)`, or `principal disable <subject>` | next request: MCP calls get 401, refresh is refused and the OAuth grant revoked |
| Remove one monitor | `revoke-grant <subject> <monitor>` | next request |
| New agent | `service add <id> --label <l>`, `grant <id> <monitor>`, `token create <id> [--days 90]` | immediately |
| Revoke an agent token | `token revoke <credential-id>` (`token list` shows ids, expiry, last use) | next request |
| Find a refused person's subject | `denied` | — |
| Audit trail | `audit --limit 100` | — |

Humans are identified by the IdP's immutable `sub`. Email is used once, to bind a pending
invitation to the first verified sign-in with that address (single use, expiring); after that it
is stored for administration only and never used to authorise. Service identities can't sign in as humans, and the reverse is also blocked.

## Secret rotation

| Secret | Rotate |
|---|---|
| Collector key | `ingest-key create <monitor>` (new key id) → `wrangler secret put INGEST_KEY_<NEW>` → `store-secret.sh <new>` and update `key_id` in the collector config → `sudo launchctl kickstart -k system/com.airgradient.collector` → `ingest-key disable <old>` → `wrangler secret delete INGEST_KEY_<OLD>`. No readings are lost: the outbox holds them during the switch. |
| Agent token | `token create` a new one, switch the agent, `token revoke` the old one. Tokens expire (default 90 days). |
| `OIDC_CLIENT_SECRET` | Rotate at the IdP, `wrangler secret put`. Existing MCP sessions keep working (they hold our tokens, not the IdP's). |
| All OAuth tokens | Revoke grants per user with `principal disable`/`enable`, or delete the `OAUTH_KV` namespace contents to force everyone to sign in again. |

## Collector

```sh
sudo launchctl print system/com.airgradient.collector | grep -E 'state|pid'
tail -f ~/Library/Logs/airgradient-collector/collector.log
collector/.venv/bin/ag-collector status        # pending backlog, last poll/delivery, errors
collector/.venv/bin/ag-collector probe         # read the sensor once (nothing stored)
sudo launchctl kickstart -k system/com.airgradient.collector   # restart
```

The outbox (`~/Library/Application Support/airgradient-collector/outbox.sqlite3`) keeps undelivered
readings for 30 days (configurable, at least 7) and sent ones for 2. Readings are keyed by
monitor and minute, so restarts, retries and replays never duplicate data.

## Alerts

A cron job every 5 minutes sends an alert when a monitor's newest reading is older than 5 minutes,
or when the collector reports a backlog covering more than 10 minutes. It repeats hourly while the
condition holds and sends `RESOLVED` when it clears. Alerts go to `ALERT_WEBHOOK_URL` (ntfy: plain
text; anything else: Slack-style `{"text": ...}`) and always to Workers Logs.

## Backups and restore

* **Daily export** to the collector host: `ops/install-backup-launchd.sh [dev|prod]` on macOS, or `ops/backup-d1.sh [dev|prod]` from cron on Linux (default dev; 04:15
  local; keeps 30 days in `~/Backups/airgradient-d1/<env>`). The token is read from
  `CLOUDFLARE_API_TOKEN`, `~/.config/airgradient-collector/cloudflare.env`, or the repo's
  git-ignored `.env` (mode 600), in that order.
* **Point in time:** D1 Time Travel, `npm run wrangler -- d1 time-travel restore airgradient-prod --timestamp <ISO>`.
* **Restore test** (do monthly and after schema changes):
  `ops/restore-test.sh ~/Backups/airgradient-d1/dev/<latest>.sql.gz dev` loads the export into a
  throwaway local D1, runs `quick_check` and `foreign_key_check`, and prints row counts next to live ones.
* **Full restore** into a new database: `wrangler d1 create airgradient-prod-restored`,
  `wrangler d1 execute airgradient-prod-restored --remote --file <export.sql>`, point
  `env.prod.d1_databases[0].database_id` at it, deploy.

## Retention

Raw 1-minute readings: 90 days. Hourly roll-ups: 730 days. Audit events: 400 days. Set
`RAW_RETENTION_DAYS`, `HOURLY_RETENTION_DAYS`, `AUDIT_RETENTION_DAYS` vars to change. Hours are
rolled up (including late replays) before raw rows are deleted.

## Capacity (Workers Free, checked 14 Oct 2026)

One monitor costs about 6k D1 rows written per day (reading + index, monitor update, roll-ups,
audit) against a 100k/day free limit, and ~80 MB for 90 days of raw data against 5 GB. Reads are
small except 31-day event/summary queries (~45k rows each), well inside 5M/day. At the free
limits D1 rejects queries until 00:00 UTC; Workers Paid removes them.

## Acceptance criteria

| | Criterion | How it is checked |
|---|---|---|
| A | New reading in MCP within 120 s | Collector polls 2 s after each minute and sends immediately; local end-to-end run: reading for 00:04:00 readable via MCP at 00:04:10. Re-check after deploy with `get_monitor_status`. |
| B | Outage buffers and replays without duplicates | `collector/tests/test_delivery.py::test_outage_buffers_then_replays_everything_once`, `worker/test/ingest.test.ts` (idempotent upsert); local run: Worker stopped 2.5 min, 5 buffered readings replayed, 6 rows / 6 distinct minutes. |
| C | Unauthorised, disabled, revoked users denied; cross-monitor denied | `worker/test/mcp.test.ts`, `worker/test/oauth.test.ts` |
| D | Human OAuth with intended clients; service identity unattended | OAuth flow tested against a mock IdP; **real-client checks pending deployment** (DEPLOY.md step 6). |
| E | Missing sensors and stale readings labelled | `mcp.test.ts` (null values, `stale`, `no_data`), `collector/tests/test_sensor.py` |
| F | Window limits, malformed payloads, rate limits, token expiry | `mcp.test.ts`, `ingest.test.ts`; rate limits use Workers Rate Limiting bindings (30/min per collector key, 120/min per identity) |
| G | D1 restore and secret rotation tested | Restore script verified against a local export; **repeat against prod after deploy**. Rotation procedure above. |
