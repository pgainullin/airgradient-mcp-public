import { audit } from "../audit";
import type { Env } from "../env";
import { isoUtc } from "../time";
import type { UpstreamIdentity } from "./oidc";
import { getPrincipal, type PrincipalRow } from "./principals";

export const MAX_INVITE_DAYS = 60;
const EMAIL = /^[^\s@<>"']{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/;

export const normaliseEmail = (email: string) => email.trim().toLowerCase();
export const isEmail = (email: string) => EMAIL.test(email.trim());

export interface Invitation {
  email: string;
  monitors: string[];
  invited_at_utc: string;
  expires_at_utc: string;
  accepted_at_utc: string | null;
  accepted_subject_id: string | null;
}

export async function createInvitation(env: Env, email: string, monitors: string[], days: number): Promise<Invitation> {
  const e = normaliseEmail(email);
  const expires = isoUtc(Date.now() + days * 86400_000);
  // Re-inviting an address replaces its invitation, pending or already used, with a fresh pending
  // one; who accepted earlier invitations stays in the audit log.
  await env.DB.prepare(
    `INSERT INTO invitations (email, monitors, expires_at_utc) VALUES (?1, ?2, ?3)
     ON CONFLICT (email) DO UPDATE SET monitors = excluded.monitors, expires_at_utc = excluded.expires_at_utc,
       invited_at_utc = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), accepted_at_utc = NULL, accepted_subject_id = NULL`,
  )
    .bind(e, JSON.stringify(monitors), expires)
    .run();
  const row = await env.DB.prepare("SELECT * FROM invitations WHERE email = ?").bind(e).first<Record<string, string | null>>();
  return { ...(row as unknown as Invitation), monitors: JSON.parse(String(row!.monitors)) };
}

/**
 * Sign-in: the caller's principal, after applying any pending invitation to their verified
 * email. A new subject is created from the invitation; an existing human subject (e.g. one whose
 * email changed at the IdP) gets the invited grants and is re-enabled. Returns null when the
 * subject is unknown and there is no usable invitation.
 */
export async function acceptInvitation(env: Env, identity: UpstreamIdentity): Promise<PrincipalRow | null> {
  const existing = await getPrincipal(env, identity.sub);
  const verified = identity.email_verified || env.OIDC_EMAILS_VERIFIED === "true";
  if (!identity.email || !verified || (existing && existing.kind !== "human")) return existing;
  const email = normaliseEmail(identity.email);
  const now = isoUtc(Date.now());

  const inv = await env.DB.prepare("SELECT 1 FROM invitations WHERE email = ? AND accepted_at_utc IS NULL AND expires_at_utc > ?")
    .bind(email, now)
    .first();
  if (!inv) return existing;

  // Never attach a second subject to an address an enabled account holds. A disabled holder (e.g.
  // the previous owner of a reassigned address) doesn't block; revoke_user disables it.
  const taken = await env.DB.prepare("SELECT 1 FROM principals WHERE lower(email) = ? AND kind = 'human' AND enabled = 1 AND subject_id != ?")
    .bind(email, identity.sub)
    .first();
  if (taken) {
    await audit(env, { subject_id: identity.sub, action: "invite_accept", outcome: "denied", detail: { email, reason: "email_already_bound" } });
    return existing;
  }

  // One atomic batch: the conditional claim makes the invitation single-use, and every write after
  // it only applies if this request's claim landed, so a failure leaves the invitation pending.
  // Grants come from the row actually claimed, never from an earlier read, so an invitation
  // replaced in the meantime can't hand out its superseded monitor list.
  const claimed = "EXISTS (SELECT 1 FROM invitations WHERE email = ?1 AND accepted_subject_id = ?2 AND accepted_at_utc = ?3)";
  const [claim] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE invitations SET accepted_at_utc = ?3, accepted_subject_id = ?2
       WHERE email = ?1 AND accepted_at_utc IS NULL AND expires_at_utc > ?3 RETURNING monitors`,
    ).bind(email, identity.sub, now),
    env.DB.prepare(
      `INSERT INTO principals (subject_id, kind, email) SELECT ?2, 'human', ?1 WHERE ${claimed}
       ON CONFLICT (subject_id) DO UPDATE SET enabled = 1, email = excluded.email`,
    ).bind(email, identity.sub, now),
    env.DB.prepare(
      `INSERT OR IGNORE INTO grants (subject_id, monitor_id, scope)
       SELECT ?2, m.id, 'read' FROM invitations i, json_each(i.monitors) j JOIN monitors m ON m.id = j.value
       WHERE i.email = ?1 AND i.accepted_subject_id = ?2 AND i.accepted_at_utc = ?3`,
    ).bind(email, identity.sub, now),
  ]);
  const row = (claim.results as { monitors: string }[])[0];
  if (!row) return existing;
  const monitors = JSON.parse(row.monitors) as unknown;
  await audit(env, { subject_id: identity.sub, action: "invite_accept", outcome: "allowed", detail: { email, monitors, existing_subject: !!existing } });
  return getPrincipal(env, identity.sub);
}
