# Decisions and open checks

Status as of 14 October 2026. The spec (§10) asks for four confirmations before coding.

## (i) AirGradient firmware API fields — verified on the device

* Checked on 17 Oct 2026 against the real monitor: model I-9PSL,
  firmware 3.7.0 (updated from 3.3.9 during setup). `GET /measures/current` returns every field
  the collector maps: `rco2`, `pm01`, `pm02`, `pm02Compensated`, `pm10`, `atmp`/`atmpCompensated`,
  `rhum`/`rhumCompensated`, `tvocIndex`, `noxIndex`, plus `serialno`, `model`, `firmware`.
  `ag-collector probe` mapped all eight values; compensated PM2.5 is used when present.
* Unmapped fields, kept in `raw_json`: `pm01Standard`/`pm02Standard`/`pm10Standard`, particle
  counts (`pm003Count` … `pm10Count`), `tvocRaw`, `noxRaw`, `wifi`, `boot`, `bootCount`, `ledMode`.
* Straight after boot the device answers with only `boot`, `wifi`, `serialno`, `firmware`,
  `model`. Measurements appeared about 2 minutes later. `tvocIndex` and `noxIndex` read 0 while
  the Sensirion algorithm warms up. The index range starts at 1, so 0 is stored as null rather
  than reported as clean air.
* The device has no sample clock, so the idempotency key is the poll time floored to the minute (UTC).

## (ii) OAuth integration — implemented, client interoperability pending

* `@cloudflare/workers-oauth-provider` 1.2.3 (maintained by Cloudflare) acts as the MCP
  authorization server: RFC 9728 protected-resource metadata, RFC 8414 AS metadata, DCR (RFC 7591),
  Client ID Metadata Documents, PKCE S256, resource indicators, 15-minute access tokens, refresh
  tokens (30 days, 7-day idle). The consent page is shown before the IdP redirect (confused-deputy
  protection) using the library's browser-bound consent/upstream helpers.
* Identity comes from a generic OIDC upstream (Cloudflare Access for SaaS or Google), not a bare
  Access redirect in front of `/mcp`. ID tokens are checked for signature (JWKS), issuer, audience,
  expiry, nonce; the code exchange uses PKCE.
* Authorisation happens server-side on every request: principal enabled + per-monitor grant. Refresh
  re-checks the allowlist and revokes the grant if the user was removed.
* MCP transport: `createMcpHandler` from `agents` 0.28.1 with `@modelcontextprotocol/server` 2.3.1,
  stateless. It serves the 2026-07-28 protocol and 2025-era clients.
* **Pending:** end-to-end sign-in from ChatGPT and Claude against the deployed dev Worker.

## (iii) D1 quotas and pricing — checked

Workers Free: 5M rows read/day, 100k rows written/day, 5 GB storage; Paid: 25B reads/50M writes per
month included. Estimated load is ~6k writes/day for one monitor. See OPERATIONS.md → Capacity.

## (iv) Service-account flow per client — design chosen, verify per client

* Unattended agents use service tokens (`agsvc_<id>_<secret>`, SHA-256 hashed in D1, expiring,
  revocable, bound to a `service` principal with its own grants), presented as
  `Authorization: Bearer`. No human email allowlist is involved.
* Works with any MCP client that can send a static bearer header: Anthropic Messages API MCP
  connector (`authorization_token`), OpenAI Responses API remote MCP tool (`authorization` / `headers`),
  MCP SDK clients. ChatGPT and Claude *apps* use the human OAuth flow.
* **Pending:** run one unattended agent against the deployed Worker.

## Other choices

* **One Worker**, no Durable Objects, no Pages, no MQTT. OAuth state in KV (the library requires it).
* **HMAC ingestion** (`X-AG-Key-Id`, `X-AG-Timestamp`, `X-AG-Signature: v1=hex(HMAC-SHA256(secret, ts + "." + body))`),
  ±300 s window. Replays inside the window are harmless because writes are idempotent. Each key
  is bound to one monitor; secrets are per-key Worker secrets `INGEST_KEY_<ID>` so keys rotate independently.
* **Server-side validation repeats the collector's** range checks: out-of-range values are stored as
  null, not clamped. The collector's prune limit (30 days) is inside the Worker's acceptance window (35 days).
* **LaunchDaemon with `UserName`** rather than a LaunchAgent (or, on Linux, a systemd system service
  with `User=`), so collection runs on a headless host without a login session. Hence the secret defaults to a mode-600 file; Keychain is optional.
* **Event thresholds** (CO2 1000/1500 ppm, PM2.5 15/35 µg/m³, VOC index 250, NOx index 20, ≥ 5 min)
  are configuration in `worker/src/metrics.ts`, not health advice.
