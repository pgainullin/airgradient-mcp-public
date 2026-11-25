import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  DB: D1Database;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  INGEST_LIMITER: RateLimit;
  MCP_LIMITER: RateLimit;

  /** Public origin of this Worker, e.g. https://air.example.com (no trailing slash). */
  PUBLIC_ORIGIN: string;
  /** Upstream OpenID Connect issuer for human sign-in (Cloudflare Access for SaaS, Google, ...). */
  OIDC_ISSUER: string;
  OIDC_CLIENT_ID: string;
  /**
   * "true" when every sign-in through this IdP proves control of the email address (e.g.
   * Cloudflare Access with the one-time-PIN login method) even if the ID token carries no
   * email_verified claim. Only used to accept email invitations.
   */
  OIDC_EMAILS_VERIFIED?: string;
  /** Optional: request this scope string from the IdP (default "openid email"). */
  OIDC_SCOPES?: string;
  /** "true" registers get_outdoor_air_quality (Singapore, NEA). Off unless set. */
  OUTDOOR_SG_NEA?: string;
  /** Retention in days (strings, as Worker vars). Defaults: raw 90, hourly 730, audit 400. */
  RAW_RETENTION_DAYS?: string;
  HOURLY_RETENTION_DAYS?: string;
  AUDIT_RETENTION_DAYS?: string;

  // Secrets (wrangler secret put ...)
  OIDC_CLIENT_SECRET: string;
  // Per collector key: INGEST_KEY_<KEY_ID> (uppercased, '-' -> '_') holds its HMAC secret.
  /** Optional webhook (ntfy, Slack-compatible) for freshness/backlog alerts. */
  ALERT_WEBHOOK_URL?: string;
}

/** What the MCP handler receives in ctx.props, for both humans and service identities. */
export interface Principal {
  subject_id: string;
  kind: "human" | "service";
}

export function retentionDays(env: Env) {
  const n = (v: string | undefined, d: number) => {
    const x = Number(v);
    return Number.isFinite(x) && x > 0 ? x : d;
  };
  return {
    raw: n(env.RAW_RETENTION_DAYS, 90),
    hourly: n(env.HOURLY_RETENTION_DAYS, 730),
    audit: n(env.AUDIT_RETENTION_DAYS, 400),
  };
}
