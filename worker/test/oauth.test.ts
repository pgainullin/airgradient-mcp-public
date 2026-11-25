import { env } from "cloudflare:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isoUtc } from "../src/time";
import { AGENT_TOKEN, ORIGIN, call, mcp, seed, tool } from "./helpers";

const ISSUER = "http://localhost:8788";
const REDIRECT = "https://client.example/callback";

let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwk: Record<string, unknown>;
/** What the fake IdP will put in the next ID token. */
let idp: { sub: string; nonce?: string; aud?: string; iss?: string; email?: string; email_verified?: boolean };

beforeAll(async () => {
  keys = await generateKeyPair("RS256", { extractable: true });
  jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
});

const realFetch = globalThis.fetch;
beforeEach(async () => {
  await seed();
  idp = { sub: "human-sub-1" };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== ISSUER) return realFetch(input as RequestInfo, init);
    if (url.pathname === "/.well-known/openid-configuration") {
      return Response.json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks` });
    }
    if (url.pathname === "/jwks") return Response.json({ keys: [jwk] });
    if (url.pathname === "/token") {
      const form = new URLSearchParams(String(init?.body));
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      expect(atob(auth.replace(/^Basic /, ""))).toBe("local-dev:test-client-secret");
      expect(form.get("client_secret")).toBeNull();
      expect(form.get("code_verifier")).toBeTruthy();
      const idToken = await new SignJWT({ nonce: idp.nonce, email: idp.email ?? "alice@example.com", email_verified: idp.email_verified ?? true })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(idp.iss ?? ISSUER)
        .setAudience(idp.aud ?? "local-dev")
        .setSubject(idp.sub)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(keys.privateKey);
      return Response.json({ access_token: "upstream-at", token_type: "Bearer", id_token: idToken });
    }
    return new Response("not found", { status: 404 });
  });
});
afterEach(() => vi.restoreAllMocks());

class Browser {
  cookies = new Map<string, string>();
  async go(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set("Cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await call(path, { ...init, headers, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return res;
  }
}

async function pkce() {
  const verifier = "v".repeat(20) + crypto.randomUUID() + crypto.randomUUID();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { verifier, challenge };
}

/** Runs DCR -> /authorize -> consent -> IdP -> callback; returns the callback response. */
async function signIn(browser = new Browser(), admin = false) {
  const reg = await call("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Test MCP client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  expect(reg.status).toBe(201);
  const client: any = await reg.json();
  const { verifier, challenge } = await pkce();
  const q = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    scope: "air:read",
    state: "client-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
  });
  const consent = await browser.go(`/authorize?${q}`);
  expect(consent.status).toBe(200);
  const page = await consent.text();
  expect(page).toContain("Test MCP client");
  const handle = /name="handle" value="([^"]+)"/.exec(page)![1];

  const approve = await browser.go("/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, decision: "approve", ...(admin ? { admin: "1" } : {}) }).toString(),
  });
  expect(approve.status).toBe(302);
  const upstream = new URL(approve.headers.get("Location")!);
  expect(upstream.origin + upstream.pathname).toBe(`${ISSUER}/auth`);
  expect(upstream.searchParams.get("code_challenge_method")).toBe("S256");
  idp.nonce ??= upstream.searchParams.get("nonce")!;

  const cb = await browser.go(`/oauth/callback?code=upstream-code&state=${encodeURIComponent(upstream.searchParams.get("state")!)}`);
  return { cb, client, verifier };
}

async function exchange(client: any, code: string, verifier: string) {
  const res = await call("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier, resource: `${ORIGIN}/mcp` }).toString(),
  });
  return { res, body: (await res.json()) as any };
}

describe("human OAuth sign-in (acceptance C, D)", () => {
  it("allowlisted user completes the flow and can read granted monitors", async () => {
    const { cb, client, verifier } = await signIn();
    expect(cb.status).toBe(302);
    const back = new URL(cb.headers.get("Location")!);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("client-state");
    const { res, body } = await exchange(client, back.searchParams.get("code")!, verifier);
    expect(res.status).toBe(200);
    expect(body.expires_in).toBeLessThanOrEqual(900);
    expect(body.scope).toBe("air:read");

    const list = await mcp(body.access_token, "tools/call", { name: "list_monitors", arguments: {} });
    expect(list.body.result.structuredContent.monitors.map((m: any) => m.monitor_id)).toEqual(["living-room"]);

    // Disable the user: the very next MCP call fails, and refresh is refused.
    await env.DB.prepare("UPDATE principals SET enabled = 0 WHERE subject_id = 'human-sub-1'").run();
    expect((await mcp(body.access_token, "tools/list")).res.status).toBe(401);
    const refresh = await call("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: body.refresh_token, client_id: client.client_id }).toString(),
    });
    expect(refresh.status).toBe(400);
    expect(((await refresh.json()) as any).error).toBe("invalid_grant");
  });

  it("a signed-in but non-allowlisted subject is refused and shown its subject id", async () => {
    idp.sub = "stranger-42";
    const { cb } = await signIn();
    expect(cb.status).toBe(403);
    expect(await cb.text()).toContain("stranger-42");
    const audit = await env.DB.prepare("SELECT outcome, detail FROM audit_events WHERE subject_id = 'stranger-42'").first<any>();
    expect(audit.outcome).toBe("denied");
  });

  it("allowlisting is by subject, not email: a service principal's id cannot log in as human", async () => {
    idp.sub = "svc-agent";
    const { cb } = await signIn();
    expect(cb.status).toBe(403);
  });

  it("rejects ID tokens with the wrong nonce, audience or issuer", async () => {
    for (const bad of [{ nonce: "wrong" }, { aud: "someone-else" }, { iss: "https://evil.example" }]) {
      idp = { sub: "human-sub-1", ...bad };
      const { cb } = await signIn();
      expect(cb.status, JSON.stringify(bad)).toBe(502);
    }
  });

  it("deny on the consent page returns access_denied to the client", async () => {
    const browser = new Browser();
    const reg: any = await (await call("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Test", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    })).json();
    const { challenge } = await pkce();
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, scope: "air:read", state: "s", code_challenge: challenge, code_challenge_method: "S256" });
    const page = await (await browser.go(`/authorize?${q}`)).text();
    const handle = /name="handle" value="([^"]+)"/.exec(page)![1];
    const res = await browser.go("/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle, decision: "deny" }).toString(),
    });
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("Location")!).searchParams.get("error")).toBe("access_denied");
  });
});

/** Signs in as the current `idp` identity and returns an MCP access token. */
async function tokenFor(sub: string, email: string, admin = true) {
  idp = { sub, email };
  const { cb, client, verifier } = await signIn(new Browser(), admin);
  expect(cb.status, await cb.clone().text()).toBe(302);
  const code = new URL(cb.headers.get("Location")!).searchParams.get("code")!;
  return (await exchange(client, code, verifier)).body.access_token as string;
}

describe("email invitations and admin tools", () => {
  beforeEach(() => env.DB.prepare("UPDATE principals SET is_admin = 1 WHERE subject_id = 'human-sub-1'").run());

  it("admin tools are listed for admins only; never for other people or service tokens", async () => {
    const names = async (t: string) => (await mcp(t, "tools/list")).body.result.tools.map((x: any) => x.name);
    expect(await names(await tokenFor("human-sub-1", "alice@example.com"))).toEqual(expect.arrayContaining(["invite_user", "list_users", "revoke_user"]));
    // A token issued while the account was not an admin stays read-only after promotion.
    await env.DB.prepare("UPDATE principals SET is_admin = 0 WHERE subject_id = 'human-sub-1'").run();
    const readOnly = await tokenFor("human-sub-1", "alice@example.com");
    await env.DB.prepare("UPDATE principals SET is_admin = 1 WHERE subject_id = 'human-sub-1'").run();
    expect(await names(readOnly)).not.toContain("invite_user");
    await env.DB.prepare("UPDATE principals SET is_admin = 0 WHERE subject_id = 'human-sub-1'").run();
    expect(await names(await tokenFor("human-sub-1", "alice@example.com"))).not.toContain("invite_user");
    // A service principal flagged admin in the database still gets no admin tools.
    await env.DB.prepare("UPDATE principals SET is_admin = 1 WHERE subject_id = 'svc-agent'").run();
    expect(await names(AGENT_TOKEN)).not.toContain("invite_user");
  });

  it("an invited person gets access on first sign-in, with no further admin step", async () => {
    const admin = await tokenFor("human-sub-1", "alice@example.com");
    const inv = await tool(admin, "invite_user", { email: " Bob@Example.com ", monitor_ids: ["living-room"] });
    expect(inv.isError, inv.text).toBe(false);
    expect(inv.data).toMatchObject({ result: "invited", email: "bob@example.com", monitors: ["living-room"] });

    const bob = await tokenFor("bob-sub", "BOB@example.com");
    const list = await tool(bob, "list_monitors");
    expect(list.data.monitors.map((m: any) => m.monitor_id)).toEqual(["living-room"]);
    expect((await mcp(bob, "tools/list")).body.result.tools.map((x: any) => x.name)).not.toContain("invite_user");

    // Single use: a different subject proving the same address is refused.
    idp = { sub: "bob-other-sub", email: "bob@example.com" };
    expect((await signIn()).cb.status).toBe(403);

    const users = await tool(admin, "list_users");
    expect(users.data.pending_invitations).toEqual([]);
    expect(users.data.users.find((u: any) => u.subject_id === "bob-sub")).toMatchObject({ email: "bob@example.com", monitors: ["living-room"], is_admin: false });
  });

  it("an invitation needs a verified email and must not have expired", async () => {
    const admin = await tokenFor("human-sub-1", "alice@example.com");
    await tool(admin, "invite_user", { email: "carol@example.com", monitor_ids: ["living-room"] });
    idp = { sub: "carol-sub", email: "carol@example.com", email_verified: false };
    expect((await signIn()).cb.status).toBe(403);

    await env.DB.prepare("UPDATE invitations SET expires_at_utc = ? WHERE email = 'carol@example.com'").bind(isoUtc(Date.now() - 1000)).run();
    idp = { sub: "carol-sub", email: "carol@example.com" };
    expect((await signIn()).cb.status).toBe(403);
  });

  it("admins can only grant monitors they can read, cannot revoke themselves, and revocation is immediate", async () => {
    const admin = await tokenFor("human-sub-1", "alice@example.com");
    const bad = await tool(admin, "invite_user", { email: "dan@example.com", monitor_ids: ["bedroom"] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("bedroom");
    expect((await tool(admin, "revoke_user", { user: "alice@example.com" })).isError).toBe(true);

    await tool(admin, "invite_user", { email: "dan@example.com", monitor_ids: ["living-room"] });
    const dan = await tokenFor("dan-sub", "dan@example.com");
    expect((await tool(admin, "revoke_user", { user: "dan@example.com" })).data.disabled_subject_id).toBe("dan-sub");
    expect((await mcp(dan, "tools/list")).res.status).toBe(401);

    // Re-inviting a used address works, but only re-enables the account on a sign-in proving the address.
    expect((await tool(admin, "invite_user", { email: "dan@example.com", monitor_ids: ["living-room"] })).data.result).toBe("invited");
    expect((await mcp(dan, "tools/list")).res.status).toBe(401);
    expect((await mcp(await tokenFor("dan-sub", "dan@example.com"), "tools/list")).res.status).toBe(200);

    const denied = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action LIKE 'tool:%' AND outcome = 'denied' AND subject_id = 'human-sub-1'").first<{ n: number }>();
    expect(denied!.n).toBe(2);
  });

  it("an invitation to a new address is applied to an existing subject on its next sign-in", async () => {
    const admin = await tokenFor("human-sub-1", "alice@example.com");
    await env.DB.prepare("INSERT INTO principals (subject_id, kind, email) VALUES ('erin-sub', 'human', 'erin.old@example.com')").run();
    await tool(admin, "invite_user", { email: "erin.new@example.com", monitor_ids: ["living-room"] });
    const erin = await tokenFor("erin-sub", "erin.new@example.com");
    expect((await tool(erin, "list_monitors")).data.monitors.map((m: any) => m.monitor_id)).toEqual(["living-room"]);
    const row = await env.DB.prepare("SELECT email FROM principals WHERE subject_id = 'erin-sub'").first<{ email: string }>();
    expect(row!.email).toBe("erin.new@example.com");
  });

  it("revoke_user resolves an exact subject id before treating it as an email", async () => {
    const admin = await tokenFor("human-sub-1", "alice@example.com");
    await env.DB.batch([
      env.DB.prepare("INSERT INTO principals (subject_id, kind, email) VALUES ('frank@example.com', 'human', 'frank.real@example.com')"),
      env.DB.prepare("INSERT INTO principals (subject_id, kind, email) VALUES ('gina-sub', 'human', 'frank@example.com')"),
    ]);
    expect((await tool(admin, "revoke_user", { user: "frank@example.com" })).data.disabled_subject_id).toBe("frank@example.com");
    const gina = await env.DB.prepare("SELECT enabled FROM principals WHERE subject_id = 'gina-sub'").first<{ enabled: number }>();
    expect(gina!.enabled).toBe(1);
  });

  it("inviting an address never grants to a stored holder of it without a fresh sign-in", async () => {
    const admin = await tokenFor("human-sub-1", "alice@example.com");
    await env.DB.prepare("INSERT INTO principals (subject_id, kind, email, enabled) VALUES ('stale-sub', 'human', 'hank@example.com', 0)").run();
    expect((await tool(admin, "invite_user", { email: "hank@example.com", monitor_ids: ["living-room"] })).data.result).toBe("invited");
    const stale = await env.DB.prepare("SELECT enabled, (SELECT COUNT(*) FROM grants WHERE subject_id = 'stale-sub') AS grants FROM principals WHERE subject_id = 'stale-sub'").first<any>();
    expect(stale).toEqual({ enabled: 0, grants: 0 });
    // The address's new holder proves it and gets access; the disabled former holder doesn't block.
    const hank = await tokenFor("hank-new-sub", "hank@example.com");
    expect((await tool(hank, "list_monitors")).data.monitors.map((m: any) => m.monitor_id)).toEqual(["living-room"]);
  });

  it("air:admin is issued only when ticked on the consent page and the account is an admin", async () => {
    const scopeOf = async (admin: boolean) => {
      idp = { sub: "human-sub-1", email: "alice@example.com" };
      const { cb, client, verifier } = await signIn(new Browser(), admin);
      return (await exchange(client, new URL(cb.headers.get("Location")!).searchParams.get("code")!, verifier)).body.scope.split(" ").sort();
    };
    expect(await scopeOf(true)).toEqual(["air:admin", "air:read"]);
    expect(await scopeOf(false)).toEqual(["air:read"]);
    const names = async (t: string) => (await mcp(t, "tools/list")).body.result.tools.map((x: any) => x.name);
    expect(await names(await tokenFor("human-sub-1", "alice@example.com", false))).not.toContain("invite_user");
    await env.DB.prepare("UPDATE principals SET is_admin = 0 WHERE subject_id = 'human-sub-1'").run();
    expect(await scopeOf(true)).toEqual(["air:read"]);
  });

  it("a refused self-revocation changes nothing, including a pending invitation for the admin", async () => {
    const admin = await tokenFor("human-sub-1", "alice@example.com");
    await tool(admin, "invite_user", { email: "alice@example.com", monitor_ids: ["living-room"] });
    expect((await tool(admin, "revoke_user", { user: "alice@example.com" })).isError).toBe(true);
    const inv = await env.DB.prepare("SELECT COUNT(*) AS n FROM invitations WHERE email = 'alice@example.com' AND accepted_at_utc IS NULL").first<{ n: number }>();
    expect(inv!.n).toBe(1);
  });

  it("revoking by subject id also cancels a pending invitation for that account's address", async () => {
    const admin = await tokenFor("human-sub-1", "alice@example.com");
    await tool(admin, "invite_user", { email: "ivy@example.com", monitor_ids: ["living-room"] });
    await tokenFor("ivy-sub", "ivy@example.com");
    await tool(admin, "invite_user", { email: "ivy@example.com", monitor_ids: ["living-room"] });
    expect((await tool(admin, "revoke_user", { user: "ivy-sub" })).data).toEqual({ cancelled_invitation: true, disabled_subject_id: "ivy-sub" });
    idp = { sub: "ivy-sub", email: "ivy@example.com" };
    expect((await signIn()).cb.status).toBe(403);
  });

  it("grants are read from the claimed invitation row (json_each), with its current monitors", async () => {
    const admin = await tokenFor("human-sub-1", "alice@example.com");
    await tool(admin, "invite_user", { email: "jo@example.com", monitor_ids: ["living-room"] });
    // Changed after it was created: the grants must follow the row as claimed.
    await env.DB.prepare(`UPDATE invitations SET monitors = '["bedroom"]' WHERE email = 'jo@example.com'`).run();
    await tokenFor("jo-sub", "jo@example.com");
    const { results } = await env.DB.prepare("SELECT monitor_id FROM grants WHERE subject_id = 'jo-sub'").all<{ monitor_id: string }>();
    expect(results.map((r) => r.monitor_id)).toEqual(["bedroom"]);
  });
});
