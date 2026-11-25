#!/usr/bin/env node
// Administration for the AirGradient MCP Worker: monitors, collector keys, principals, grants,
// service tokens, audit. Talks to D1 through `wrangler d1 execute`; prints secrets once, stores
// only hashes. Usage: npm run admin -- --env <local|dev|prod> <command> [args]
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const USAGE = `Usage: npm run admin -- --env <local|dev|prod> <command> ...

Monitors
  monitor add <id> --label <text> [--location <text>]
  monitor enable|disable <id>
  monitor list

Collector keys (HMAC, bound to one monitor)
  ingest-key create <monitor-id> [--key-id <id>]   prints the secret + wrangler command
  ingest-key enable|disable <key-id>
  ingest-key list

Principals and grants
  human add <idp-subject> --email <email>          subject = the IdP 'sub' (shown on the denied page)
  service add <id> --label <text>
  principal enable|disable <subject>               disable takes effect on the next request
  principal admin|unadmin <subject>                admins get invite_user/list_users/revoke_user (humans only)
  principal list
  grant <subject> <monitor-id>
  revoke-grant <subject> <monitor-id>

Service tokens (for unattended agents)
  token create <service-subject> [--days 90]        prints the token once
  token revoke <credential-id>
  token list

Audit
  denied [--limit 20]                              recent refused logins (to find subject ids)
  audit [--limit 50]
`;

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    env: { type: "string" },
    label: { type: "string" },
    location: { type: "string" },
    email: { type: "string" },
    days: { type: "string", default: "90" },
    limit: { type: "string" },
    "key-id": { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

if (opts.help || positionals.length === 0) {
  console.log(USAGE);
  process.exit(0);
}
if (!["local", "dev", "prod"].includes(opts.env ?? "")) die("--env local|dev|prod is required");

function die(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
function id(value, what) {
  if (!value || !ID.test(value)) die(`${what} must match ${ID} (got ${JSON.stringify(value)})`);
  return value;
}
function need(value, what) {
  if (!value) die(`${what} is required`);
  return value;
}
/** SQL string literal. Inputs are also validated; this is the second line of defence. */
const q = (v) => (v === null || v === undefined ? "NULL" : `'${String(v).replace(/'/g, "''")}'`);
const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

// Your deployment config (git-ignored) when present, else the committed template.
const DEPLOY_CONFIG = new URL("../wrangler.deploy.jsonc", import.meta.url);

function d1(sql) {
  const args = ["wrangler", "d1", "execute", "DB", "--json", "--command", sql];
  if (existsSync(DEPLOY_CONFIG)) args.push("--config", fileURLToPath(DEPLOY_CONFIG));
  if (opts.env === "local") args.push("--local");
  else args.push("--remote", "--env", opts.env);
  let out;
  try {
    out = execFileSync("npx", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    die(`wrangler failed:\n${err.stderr || err.stdout || err.message}`);
  }
  const parsed = JSON.parse(out);
  return parsed.flatMap((r) => r.results ?? []);
}

const table = (rows) => (rows.length ? console.table(rows) : console.log("(none)"));

const [cmd, sub, ...rest] = positionals;

switch (`${cmd} ${["grant", "revoke-grant", "denied", "audit"].includes(cmd) ? "" : sub ?? ""}`.trim()) {
  case "monitor add": {
    const monitorId = id(rest[0], "monitor id");
    d1(`INSERT INTO monitors (id, label, location) VALUES (${q(monitorId)}, ${q(need(opts.label, "--label"))}, ${q(opts.location)})`);
    console.log(`monitor ${monitorId} added`);
    break;
  }
  case "monitor enable":
  case "monitor disable":
    d1(`UPDATE monitors SET enabled = ${sub === "enable" ? 1 : 0} WHERE id = ${q(id(rest[0], "monitor id"))}`);
    console.log(`monitor ${rest[0]} ${sub}d`);
    break;
  case "monitor list":
    table(d1("SELECT id, label, location, enabled, model, firmware, last_measured_at_utc, collector_backlog FROM monitors ORDER BY id"));
    break;

  case "ingest-key create": {
    const monitorId = id(rest[0], "monitor id");
    const keyId = id(opts["key-id"] ?? `${monitorId}-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`.slice(0, 48), "key id");
    const secret = randomBytes(32).toString("hex");
    d1(`INSERT INTO ingestion_keys (key_id, monitor_id) VALUES (${q(keyId)}, ${q(monitorId)})`);
    const secretName = `INGEST_KEY_${keyId.toUpperCase().replace(/-/g, "_")}`;
    console.log(`ingestion key ${keyId} bound to ${monitorId}.

1) Store the secret in the Worker (paste it when prompted):
   npm run wrangler -- secret put ${secretName}${opts.env === "local" ? "   # local: add to .dev.vars instead" : ` --env ${opts.env}`}

2) Store the same secret for the collector on the collector host (mode 600):
   collector/scripts/store-secret.sh ${keyId}

Secret (shown once):
${secret}`);
    break;
  }
  case "ingest-key enable":
  case "ingest-key disable":
    d1(`UPDATE ingestion_keys SET enabled = ${sub === "enable" ? 1 : 0} WHERE key_id = ${q(id(rest[0], "key id"))}`);
    console.log(`ingestion key ${rest[0]} ${sub}d`);
    break;
  case "ingest-key list":
    table(d1("SELECT key_id, monitor_id, enabled, created_at_utc FROM ingestion_keys ORDER BY created_at_utc"));
    break;

  case "human add": {
    const subject = need(rest[0], "IdP subject");
    if (subject.length > 255) die("subject too long");
    d1(`INSERT INTO principals (subject_id, kind, email) VALUES (${q(subject)}, 'human', ${q(need(opts.email, "--email"))})`);
    console.log(`human ${subject} (${opts.email}) allowlisted; now grant monitors with: grant ${subject} <monitor-id>`);
    break;
  }
  case "service add": {
    const subject = id(rest[0], "service id");
    d1(`INSERT INTO principals (subject_id, kind, label) VALUES (${q(subject)}, 'service', ${q(need(opts.label, "--label"))})`);
    console.log(`service ${subject} added; grant monitors, then: token create ${subject}`);
    break;
  }
  case "principal enable":
  case "principal disable": {
    const subject = need(rest[0], "subject");
    d1(`UPDATE principals SET enabled = ${sub === "enable" ? 1 : 0} WHERE subject_id = ${q(subject)}`);
    console.log(`principal ${subject} ${sub}d`);
    break;
  }
  case "principal admin":
  case "principal unadmin": {
    const subject = need(rest[0], "subject");
    const rows = d1(`SELECT kind FROM principals WHERE subject_id = ${q(subject)}`);
    if (rows[0]?.kind !== "human") die(`${subject} is not a human principal`);
    d1(`UPDATE principals SET is_admin = ${sub === "admin" ? 1 : 0} WHERE subject_id = ${q(subject)}`);
    console.log(`principal ${subject} is ${sub === "admin" ? "now" : "no longer"} an admin`);
    break;
  }
  case "principal list":
    table(d1(`SELECT p.subject_id, p.kind, p.email, p.label, p.enabled, p.is_admin,
                     (SELECT group_concat(monitor_id) FROM grants g WHERE g.subject_id = p.subject_id) AS monitors
              FROM principals p ORDER BY p.kind, p.subject_id`));
    break;
  case "grant": {
    const [subject, monitorId] = [need(sub, "subject"), id(rest[0], "monitor id")];
    d1(`INSERT OR IGNORE INTO grants (subject_id, monitor_id, scope) VALUES (${q(subject)}, ${q(monitorId)}, 'read')`);
    console.log(`${subject} may read ${monitorId}`);
    break;
  }
  case "revoke-grant": {
    const [subject, monitorId] = [need(sub, "subject"), id(rest[0], "monitor id")];
    d1(`DELETE FROM grants WHERE subject_id = ${q(subject)} AND monitor_id = ${q(monitorId)}`);
    console.log(`${subject} may no longer read ${monitorId}`);
    break;
  }

  case "token create": {
    const subject = id(rest[0], "service subject");
    const days = Number(opts.days);
    if (!Number.isInteger(days) || days < 1 || days > 366) die("--days must be 1..366");
    const credentialId = randomBytes(8).toString("hex");
    const secret = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(secret).digest("hex");
    const expires = new Date(Date.now() + days * 86400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const rows = d1(`SELECT kind FROM principals WHERE subject_id = ${q(subject)}`);
    if (rows[0]?.kind !== "service") die(`${subject} is not a service principal`);
    d1(`INSERT INTO service_credentials (credential_id, subject_id, secret_sha256, expires_at_utc)
        VALUES (${q(credentialId)}, ${q(subject)}, ${q(hash)}, ${q(expires)})`);
    console.log(`credential ${credentialId} for ${subject}, expires ${expires}.
Use as: Authorization: Bearer <token>. Shown once:
agsvc_${credentialId}_${secret}`);
    break;
  }
  case "token revoke":
    d1(`UPDATE service_credentials SET enabled = 0 WHERE credential_id = ${q(need(rest[0], "credential id"))}`);
    console.log(`credential ${rest[0]} revoked`);
    break;
  case "token list":
    table(d1(`SELECT credential_id, subject_id, enabled, created_at_utc, expires_at_utc, last_used_at_utc,
                     CASE WHEN expires_at_utc <= ${q(nowIso())} THEN 'expired' ELSE '' END AS note
              FROM service_credentials ORDER BY created_at_utc`));
    break;

  case "denied":
    table(d1(`SELECT time, subject_id, json_extract(detail, '$.email') AS email, json_extract(detail, '$.reason') AS reason
              FROM audit_events WHERE action = 'login' AND outcome = 'denied'
              ORDER BY id DESC LIMIT ${Math.min(Number(opts.limit ?? 20) || 20, 500)}`));
    break;
  case "audit":
    table(d1(`SELECT time, subject_id, action, monitor_id, outcome FROM audit_events
              ORDER BY id DESC LIMIT ${Math.min(Number(opts.limit ?? 50) || 50, 500)}`));
    break;

  default:
    console.error(USAGE);
    process.exit(1);
}
