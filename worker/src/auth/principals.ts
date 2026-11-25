import type { Env, Principal } from "../env";
import { isoUtc } from "../time";

export interface PrincipalRow {
  subject_id: string;
  kind: "human" | "service";
  email: string | null;
  enabled: number;
  is_admin: number;
}

export async function getPrincipal(env: Env, subjectId: string): Promise<PrincipalRow | null> {
  return env.DB.prepare("SELECT subject_id, kind, email, enabled, is_admin FROM principals WHERE subject_id = ?")
    .bind(subjectId)
    .first<PrincipalRow>();
}

/** The principal's current row if it exists, is enabled and has the expected kind; otherwise null. */
export async function activePrincipal(env: Env, principal: Principal): Promise<PrincipalRow | null> {
  const row = await getPrincipal(env, principal.subject_id);
  return row && row.enabled === 1 && row.kind === principal.kind ? row : null;
}

/** Admin rights are for humans only: an unattended service token can never manage access. */
export const isAdmin = (row: PrincipalRow) => row.kind === "human" && row.is_admin === 1;

/** Monitors this principal may read. Disabled monitors are excluded. */
export async function readableMonitors(env: Env, subjectId: string): Promise<Set<string>> {
  const { results } = await env.DB.prepare(
    `SELECT g.monitor_id FROM grants g JOIN monitors m ON m.id = g.monitor_id
     WHERE g.subject_id = ? AND g.scope = 'read' AND m.enabled = 1`,
  )
    .bind(subjectId)
    .all<{ monitor_id: string }>();
  return new Set(results.map((r) => r.monitor_id));
}

export const SERVICE_TOKEN_PREFIX = "agsvc";

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Service tokens look like `agsvc_<credential_id>_<secret>`. Returns the principal when the
 * credential exists, is enabled, unexpired, and belongs to an enabled service principal.
 */
export async function resolveServiceToken(env: Env, token: string): Promise<Principal | null> {
  const match = /^agsvc_([a-z0-9]{8,32})_([A-Za-z0-9_-]{32,128})$/.exec(token);
  if (!match) return null;
  const [, credentialId, secret] = match;
  const row = await env.DB.prepare(
    `SELECT c.subject_id, c.secret_sha256, c.enabled AS cred_enabled, c.expires_at_utc,
            p.kind, p.enabled AS principal_enabled
     FROM service_credentials c JOIN principals p ON p.subject_id = c.subject_id
     WHERE c.credential_id = ?`,
  )
    .bind(credentialId)
    .first<{
      subject_id: string;
      secret_sha256: string;
      cred_enabled: number;
      expires_at_utc: string;
      kind: string;
      principal_enabled: number;
    }>();
  const presented = await sha256Hex(secret);
  if (!row || !constantTimeEqual(presented, row.secret_sha256)) return null;
  const now = isoUtc(Date.now());
  if (!row.cred_enabled || !row.principal_enabled || row.kind !== "service" || row.expires_at_utc <= now) return null;
  // At most one write per credential per five minutes.
  await env.DB.prepare(
    "UPDATE service_credentials SET last_used_at_utc = ?1 WHERE credential_id = ?2 AND (last_used_at_utc IS NULL OR last_used_at_utc < ?3)",
  )
    .bind(now, credentialId, isoUtc(Date.now() - 5 * 60_000))
    .run();
  return { subject_id: row.subject_id, kind: "service" };
}
