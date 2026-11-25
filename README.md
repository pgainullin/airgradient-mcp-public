# AirGradient ONE → private MCP service

> **Personal project, shared as is.** I built this for my own sensor and publish it in case the
> design is useful to someone. Please don't expect support: issues and pull requests may go
> unanswered, there is no roadmap, and things may change or break without notice. Fork freely.

Authenticated, read-only access to live and historical indoor air quality from an AirGradient ONE,
for allowlisted people (ChatGPT, Claude and other MCP clients, via OAuth) and unattended agents
(service tokens). Nothing on the home network accepts inbound connections.

```
AirGradient ONE ──HTTP poll 60 s──▶ collector (Mac/Linux) ──HTTPS POST /ingest (HMAC)──▶ Cloudflare Worker ──▶ D1
   (home Wi-Fi)                      SQLite outbox                                       │
                                                                       OAuth-protected /mcp (Streamable HTTP)
                                                                                         ▼
                                                                    ChatGPT · Claude · agents (service tokens)
```

| Directory | What |
|---|---|
| [`worker/`](worker/) | One TypeScript Worker: `/ingest`, OAuth 2.1 authorization server, `/mcp`, `/health`, `/status`, cron jobs (roll-ups, retention, alerts). D1 schema in `worker/migrations/`. |
| [`collector/`](collector/) | Python 3.12+ collector for an always-on machine on the home network (macOS or Linux): polls the sensor, stores every reading in SQLite before sending, retries with backoff, runs under launchd or systemd. |
| [`ops/`](ops/) | Daily D1 export and restore test. |
| [`docs/`](docs/) | [Deploy](docs/DEPLOY.md) · [Operations](docs/OPERATIONS.md) · [Decisions and open checks](docs/DECISIONS.md) |

## MCP tools

All read-only, all scoped to the monitors the caller has been granted. Admins also get
`invite_user`, `list_users` and `revoke_user` for managing access (see [Operations](docs/OPERATIONS.md)).

| Tool | Returns |
|---|---|
| `list_monitors()` | Monitors you can read, with device details and freshness |
| `get_current_air_quality(monitor_id)` | Latest reading with units; `stale` after 3 minutes; null for missing sensors |
| `get_air_quality_history(monitor_id, metric, from, to, resolution, cursor)` | `raw` / `5m` / `15m` (≤ 31 days) or `1h` / `1d` (≤ 2 years), paged at 1000 points |
| `get_air_quality_summary(monitor_id, from, to)` | Avg/min/max per metric, coverage, minutes above thresholds |
| `get_air_quality_events(monitor_id, from, to)` | Threshold episodes (CO2, PM2.5, VOC, NOx) and data gaps, ≤ 31 days |
| `get_monitor_status(monitor_id)` | Pipeline health: last reading/arrival, firmware, collector backlog |
| `get_outdoor_air_quality(region?)` | *Optional, off by default (`OUTDOOR_SG_NEA`).* Outdoor air in Singapore from NEA (hourly): 24-h PSI with descriptor, 1-h PM2.5 with NEA band, PM10, NO2, SO2, O3, CO per region; marked `stale` if NEA misses its schedule |

Timestamps are ISO 8601 UTC. Metrics: `co2` ppm, `pm1`/`pm25`/`pm10` µg/m³, `temperature` °C,
`humidity` %RH, `voc_index`, `nox_index` (Sensirion indices).

## Development

```sh
cd worker && npm ci && npm test && npm run typecheck     # 56 tests, run in the Workers runtime
cd collector && uv sync && uv run pytest                 # 13 tests
```

Local end to end (no Cloudflare account needed):

```sh
cd worker && cp .dev.vars.example .dev.vars && npm run migrate:local
npm run admin -- --env local monitor add living-room --label "Living room"
npm run admin -- --env local ingest-key create living-room --key-id local-key   # put secret in .dev.vars as INGEST_KEY_LOCAL_KEY
npx wrangler dev                                                                # http://localhost:8787
python3 ../collector/scripts/fake_sensor.py 8790 &                               # stand-in sensor
```

Then point a collector config at `http://127.0.0.1:8790` and `http://localhost:8787/ingest`.

To deploy your own, follow [docs/DEPLOY.md](docs/DEPLOY.md): you put your hostnames, identity
provider and Cloudflare resource ids in `worker/wrangler.deploy.jsonc` (git-ignored), not in the
committed template.

## License

[MIT](LICENSE). Not affiliated with AirGradient.
