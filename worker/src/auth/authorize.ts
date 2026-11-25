import {
  AuthorizationError,
  CimdFetchError,
  authorizationErrorRedirect,
  type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import { audit } from "../audit";
import type { Env, Principal } from "../env";
import { escapeHtml, html } from "../http";
import { exchangeCode, randomToken, upstreamAuthorizeUrl } from "./oidc";
import { acceptInvitation } from "./invitations";
import { isAdmin } from "./principals";

export const SCOPE_READ = "air:read";
/** Access management (the admin tools). Issued only to admins, at sign-in. */
export const SCOPE_ADMIN = "air:admin";


/** OAuth user ids must not contain ':'; IdP subjects may (e.g. Access uses UUIDs, Google digits). */
export const userIdFor = (subjectId: string) => encodeURIComponent(subjectId);

function page(title: string, body: string, status = 200, headers?: Headers): Response {
  return html(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#222}
code{background:#f3f3f3;padding:0 .25rem}button{font:inherit;padding:.4rem 1rem;margin-right:.5rem}
.warn{background:#fff4d6;padding:.5rem .75rem;border-radius:4px}</style>
<h1>${escapeHtml(title)}</h1>${body}</html>`,
    status,
    headers,
  );
}

function consentPage(d: ConsentDescription, handle: string, headers: Headers): Response {
  const origin = d.clientDomain
    ? `Published by <strong>${escapeHtml(d.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  const loopback = d.redirectIsLoopback
    ? `<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>`
    : "";
  return page(
    `Allow ${d.clientName} to read air quality?`,
    `<p>${origin} Access will be sent to <strong>${escapeHtml(d.redirectHost)}</strong>.</p>${loopback}
<p>It will be able to read measurements from the monitors you have been granted. It cannot change anything unless you tick the box below.</p>
<form method="post">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
<p><label><input type="checkbox" name="admin" value="1"${d.scope.includes(SCOPE_ADMIN) ? " checked" : ""}> Also let it manage access: invite people and remove their access. Only has an effect if you are an administrator.</label></p>
<p><button name="decision" value="approve">Continue to sign in</button><button name="decision" value="deny">Deny</button></p>
</form>`,
    200,
    headers,
  );
}

function renderAuthError(error: unknown): Response {
  if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
  if (error instanceof AuthorizationError) {
    return page("Sign-in could not continue", `<p>${escapeHtml(error.description)}</p><p>Start again from your MCP client.</p>`, 400);
  }
  if (error instanceof CimdFetchError) {
    return page("Sign-in could not continue", "<p>This app could not be verified.</p>", 400);
  }
  throw error;
}

/** GET/POST /authorize: consent first, then hand the browser to the upstream IdP. */
export async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      // Consent is asked on every authorization, never remembered: a remembered approval can't
      // carry the admin choice, and clients re-authorize rarely (refresh tokens).
      const consent = await oauth.beginConsent(authRequest);
      return consentPage(details, consent.handle, consent.headers);
    }
    if (request.method === "POST") {
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(request, handle, {
        scope: form.get("admin") === "1" ? [SCOPE_READ, SCOPE_ADMIN] : [SCOPE_READ],
      });
      return startUpstream(env, approved.request, approved.headers);
    }
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  } catch (error) {
    return renderAuthError(error);
  }
}

async function startUpstream(env: Env, authRequest: Parameters<Env["OAUTH_PROVIDER"]["beginUpstream"]>[0], headers: Headers) {
  const verifier = randomToken(48);
  const nonce = randomToken(24);
  const { state, headers: out } = await env.OAUTH_PROVIDER.beginUpstream(authRequest, { data: { verifier, nonce }, headers });
  out.set("Location", await upstreamAuthorizeUrl(env, state, verifier, nonce));
  return new Response(null, { status: 302, headers: out });
}

/** GET /oauth/callback: verify the IdP's answer, enforce the allowlist, issue our grant. */
export async function handleCallback(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  let resumed;
  try {
    resumed = await oauth.finishUpstream<{ verifier: string; nonce: string }>(request);
  } catch (error) {
    return renderAuthError(error);
  }
  const { request: original, data, headers } = resumed;
  const params = new URL(request.url).searchParams;
  const code = params.get("code");
  if (params.get("error") || !code) {
    headers.set("Location", authorizationErrorRedirect(original, "access_denied"));
    return new Response(null, { status: 302, headers });
  }

  let identity;
  try {
    identity = await exchangeCode(env, code, data.verifier, data.nonce);
  } catch (err) {
    console.error("upstream sign-in failed", err instanceof Error ? err.message : err);
    await audit(env, { action: "login", outcome: "error", detail: { reason: "upstream_failure" } });
    return page("Sign-in failed", "<p>The identity provider's response could not be verified. Try again.</p>", 502, headers);
  }

  const principal = await acceptInvitation(env, identity);
  if (!principal || principal.kind !== "human" || !principal.enabled) {
    await audit(env, {
      subject_id: identity.sub,
      action: "login",
      outcome: "denied",
      detail: { reason: principal ? "disabled" : "not_allowlisted", email: identity.email, client_id: original.clientId },
    });
    return page(
      "Not authorised",
      `<p>You signed in successfully, but this account is not allowed to read air-quality data.</p>
<p>If you should have access, ask the administrator to invite <strong>${escapeHtml(identity.email ?? "your email address")}</strong>, then sign in again.
If they ask for it, your subject ID is <code>${escapeHtml(identity.sub)}</code>.</p>`,
      403,
      headers,
    );
  }

  const props: Principal = { subject_id: principal.subject_id, kind: "human" };
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: userIdFor(principal.subject_id),
    metadata: { email: principal.email },
    // air:admin only when the person ticked it on the consent page and is an admin now. Tokens
    // issued without it never gain the admin tools, even if the account is promoted later.
    scope: original.scope.includes(SCOPE_ADMIN) && isAdmin(principal) ? [SCOPE_READ, SCOPE_ADMIN] : [SCOPE_READ],
    props,
  });
  await audit(env, { subject_id: principal.subject_id, action: "login", outcome: "allowed", detail: { client_id: original.clientId } });
  headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers });
}
