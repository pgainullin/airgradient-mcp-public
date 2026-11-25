import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { Env } from "../env";

/**
 * Minimal OpenID Connect relying party for the upstream identity provider (Cloudflare Access
 * for SaaS, Google, ...). Authorization code flow with PKCE (S256) and a nonce; the ID token's
 * signature, issuer, audience, expiry and nonce are all verified.
 */
interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

let cached: { issuer: string; discovery: Discovery; jwks: ReturnType<typeof createRemoteJWKSet> } | null = null;

async function discover(env: Env) {
  if (cached?.issuer === env.OIDC_ISSUER) return cached;
  const url = `${env.OIDC_ISSUER.replace(/\/$/, "")}/.well-known/openid-configuration`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`OIDC discovery failed: ${res.status}`);
  const discovery = (await res.json()) as Discovery;
  if (discovery.issuer !== env.OIDC_ISSUER) {
    throw new Error(`OIDC issuer mismatch: configured ${env.OIDC_ISSUER}, discovered ${discovery.issuer}`);
  }
  cached = { issuer: env.OIDC_ISSUER, discovery, jwks: createRemoteJWKSet(new URL(discovery.jwks_uri)) };
  return cached;
}

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function s256(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

export const callbackUrl = (env: Env) => `${env.PUBLIC_ORIGIN}/oauth/callback`;

export async function upstreamAuthorizeUrl(env: Env, state: string, verifier: string, nonce: string): Promise<string> {
  const { discovery } = await discover(env);
  const url = new URL(discovery.authorization_endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", env.OIDC_CLIENT_ID);
  url.searchParams.set("redirect_uri", callbackUrl(env));
  url.searchParams.set("scope", env.OIDC_SCOPES || "openid email");
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", await s256(verifier));
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export interface UpstreamIdentity {
  sub: string;
  email: string | null;
  email_verified: boolean;
}

export async function exchangeCode(env: Env, code: string, verifier: string, nonce: string): Promise<UpstreamIdentity> {
  const { discovery, jwks } = await discover(env);
  // client_secret_basic: the method every OAuth server must support (RFC 6749 §2.3.1). Cloudflare
  // Access does not advertise token_endpoint_auth_methods_supported, so we use the guaranteed one.
  const basic = btoa(`${encodeURIComponent(env.OIDC_CLIENT_ID)}:${encodeURIComponent(env.OIDC_CLIENT_SECRET)}`);
  const res = await fetch(discovery.token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", Authorization: `Basic ${basic}` },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: callbackUrl(env),
      code_verifier: verifier,
    }),
  });
  if (!res.ok) throw new Error(`upstream token exchange failed: ${res.status}`);
  const body = (await res.json()) as { id_token?: string };
  if (!body.id_token) throw new Error("upstream token response has no id_token");

  const { payload } = await jwtVerify(body.id_token, jwks, {
    issuer: env.OIDC_ISSUER,
    audience: env.OIDC_CLIENT_ID,
    clockTolerance: 30,
    requiredClaims: ["sub", "exp", "iat"],
  });
  const claims = payload as JWTPayload & { nonce?: string; email?: string; email_verified?: boolean };
  if (claims.nonce !== nonce) throw new Error("upstream id_token nonce mismatch");
  if (!claims.sub) throw new Error("upstream id_token has no sub");
  return {
    sub: claims.sub,
    email: typeof claims.email === "string" ? claims.email : null,
    email_verified: claims.email_verified === true,
  };
}
