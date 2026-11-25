# Deploy

Follows the spec's build sequence. Do `dev` first, then repeat for `prod`. Commands run from `worker/`
unless noted.

The committed `wrangler.jsonc` is a template with `REPLACE_ME` placeholders; leave it as it is.
Copy it to `wrangler.deploy.jsonc` (git-ignored) and put your hostnames, IdP and resource ids
there. `npm run wrangler -- <args>`, `npm run deploy:*` / `migrate:*`, the admin CLI and the
`ops/` scripts use `wrangler.deploy.jsonc` whenever it exists; local dev and tests use the template.

```sh
cp wrangler.jsonc wrangler.deploy.jsonc
```

## 0. Cloudflare access on the collector host

The collector host (a Mac mini or a Linux box, both work) is usually headless, so use an API token rather than `wrangler login`:
create a token with *Workers Scripts: Edit*, *D1: Edit*, *Workers KV Storage: Edit*,
*Workers Routes: Edit* and *Zone: Read* for your zone, then

```sh
export CLOUDFLARE_API_TOKEN=...   # or keep it in ~/.config/airgradient-collector/cloudflare.env (mode 600)
npm run wrangler -- whoami
```

## 1. Provision Worker, D1, KV, custom domain, secrets

```sh
npm run wrangler -- d1 create airgradient-dev                # -> database_id into env.dev.d1_databases
npm run wrangler -- kv namespace create OAUTH_KV --env dev   # -> id into env.dev.kv_namespaces
```

In `wrangler.deploy.jsonc` → `env.dev`, set `routes[0].pattern` and `PUBLIC_ORIGIN` to your hostname
(e.g. `air-dev.example.com`; the zone must be on Cloudflare). If you are in Singapore and want the
`get_outdoor_air_quality` tool (NEA data), set `OUTDOOR_SG_NEA` to `"true"`; elsewhere leave it
`"false"` and the tool is not offered. Then:

```sh
npm run migrate:dev
npm run wrangler -- secret put OIDC_CLIENT_SECRET --env dev      # from step 5
npm run wrangler -- secret put ALERT_WEBHOOK_URL --env dev       # optional: e.g. https://ntfy.sh/<private-topic>
npm run deploy:dev
curl https://air-dev.example.com/health                   # {"status":"ok"}
```

## 2. Sensor and collector (Mac mini or Linux)

1. Reserve a DHCP address for the AirGradient on the router. Make sure the local API is on
   (`configurationControl` is `local` or `both`; see AirGradient's local-server docs).
2. Configure and probe:

   ```sh
   mkdir -p ~/.config/airgradient-collector && chmod 700 ~/.config/airgradient-collector
   cp collector/config.example.toml ~/.config/airgradient-collector/config.toml   # edit sensor_url, ingest_url, monitor_id, key_id
   cd collector && uv sync && uv run ag-collector probe
   ```

   `probe` prints the device JSON next to the mapped values and lists unmapped fields, so you
   can confirm the installed firmware's keys before relying on them.

## 3. Register the monitor and its collector key

```sh
npm run admin -- --env dev monitor add living-room --label "Living room" --location "Home"
npm run admin -- --env dev ingest-key create living-room      # prints the secret once
npm run wrangler -- secret put INGEST_KEY_<KEY_ID_UPPERCASE> --env dev   # exact name is printed above
../collector/scripts/store-secret.sh <key-id>                 # same secret, mode 600 on the collector host
../collector/scripts/install-launchd.sh                       # macOS: LaunchDaemon, runs from boot
../collector/scripts/install-systemd.sh                       # Linux: systemd service, runs from boot
```

Within two minutes `get_monitor_status` (or `/status` with a service token) shows fresh data.

## 4. MCP tools

Deployed with the Worker. Verify discovery:

```sh
curl -si https://air-dev.example.com/mcp -X POST | grep -i www-authenticate
curl -s https://air-dev.example.com/.well-known/oauth-protected-resource/mcp
curl -s https://air-dev.example.com/.well-known/oauth-authorization-server
```

## 5. Human sign-in (upstream OpenID Connect)

The Worker is the OAuth authorization server for MCP clients (DCR, CIMD, PKCE S256, 15-minute
access tokens, refresh tokens). For *who the person is* it delegates to one OIDC provider:

**Cloudflare Access for SaaS (recommended when you already use Zero Trust).** Zero Trust → Access →
Applications → Add → SaaS → OIDC. Redirect URL: `https://air-dev.example.com/oauth/callback`.
Scopes: `openid email`. Add an Access policy for the people allowed to sign in. Copy the client ID,
client secret and issuer into `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` (secret) and `OIDC_ISSUER`.

**Google.** Google Cloud console → OAuth client (Web). Redirect URI as above.
`OIDC_ISSUER=https://accounts.google.com`.

Either way, passing the IdP is not enough: the subject must also be in `principals` and have a grant.
The Access policy can therefore allow everyone who proves an email address; the Worker decides who
reads data.

Make yourself an admin once, after your first sign-in:

```sh
npm run admin -- --env dev denied                          # your subject id, from the refused sign-in
npm run admin -- --env dev human add <subject> --email you@example.com
npm run admin -- --env dev grant <subject> living-room
npm run admin -- --env dev principal admin <subject>
```

Then invite everyone else from your MCP client with `invite_user(email, monitor_ids)`. On their
first sign-in with that email the invitation is bound to their subject; no further step is needed.
Invitations need a verified email: the ID token's `email_verified`, or `OIDC_EMAILS_VERIFIED=true`
when every login method proves the address (Access with the one-time PIN only).

## 6. Connect clients

| Client | How |
|---|---|
| Claude (web/desktop) | Settings → Connectors → Add custom connector → `https://air.example.com/mcp` |
| Claude Code | `claude mcp add --transport http air https://air.example.com/mcp` |
| ChatGPT | Settings → Apps & Connectors → (developer mode) Create → MCP URL `https://air.example.com/mcp`, OAuth |
| Agents | `npm run admin -- service add <id> --label ...`, `grant`, `token create <id>`; send `Authorization: Bearer agsvc_...` (Anthropic API: `authorization_token` on the MCP server; OpenAI Responses API: the MCP tool's `authorization`/`headers`) |

Record the result of each client in [DECISIONS.md](DECISIONS.md) (acceptance D).

## 7. Retention, monitoring, backups

Already active after deploy: cron every 5 minutes (hourly roll-ups, freshness and backlog alerts)
and daily at 03:23 UTC (retention: raw 90 days, hourly 730 days, audit 400 days; override with
`RAW_RETENTION_DAYS` etc. vars). Install the daily D1 export with `ops/install-backup-launchd.sh`
(macOS; on Linux, run `ops/backup-d1.sh` from cron or a systemd timer) and run a restore test (see [OPERATIONS.md](OPERATIONS.md)).

Add zone-level protection in the dashboard (Security → WAF):

* **Rate limiting rule** on `/ingest`: e.g. 60 requests/minute per IP. The Worker's own limiter is
  keyed by collector key id, which an unauthenticated caller can vary, so this is the outer guard.
* **Rate limiting rule** on `/authorize`, `/oauth/*`: e.g. 30 requests/minute per IP.
* Optionally a custom rule allowing `/ingest` only from your home IP range, if it is stable.

## Production

Repeat 1–7 with `--env prod` and `npm run migrate:prod` / `deploy:prod`, separate D1 and KV,
separate secrets, separate ingestion key. The collector talks to one environment at a time.
