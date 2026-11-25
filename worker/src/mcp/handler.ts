import { insufficientScope, type OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { audit } from "../audit";
import { SCOPE_ADMIN, SCOPE_READ } from "../auth/authorize";
import { activePrincipal, isAdmin, readableMonitors } from "../auth/principals";
import type { Env, Principal } from "../env";
import { json } from "../http";
import { createServer } from "./server";

/**
 * Protected /mcp handler. The OAuth provider has already validated the bearer token
 * (signature/lookup, audience, expiry) before this runs; here we apply our own policy on
 * every request: scope, principal still enabled, rate limit, per-monitor grants, admin role.
 */
export const mcpApiHandler = {
  async fetch(request: Request, env: Env, ctx: OAuthResourceContext<Principal>): Promise<Response> {
    const principal = ctx.props;
    if (!principal?.subject_id || (principal.kind !== "human" && principal.kind !== "service")) {
      return json({ error: "invalid_token" }, 401);
    }
    // Provider-issued tokens carry scopes; service tokens are scoped by their grants instead.
    if (principal.kind === "human" && !ctx.auth.scope.includes(SCOPE_READ)) {
      return insufficientScope(ctx.auth, [SCOPE_READ]);
    }
    const row = await activePrincipal(env, principal);
    if (!row) {
      await audit(env, { subject_id: principal.subject_id, action: "mcp", outcome: "denied", detail: { reason: "principal_disabled" } });
      return json({ error: "invalid_token", error_description: "This identity has been disabled." }, 401, {
        "WWW-Authenticate": 'Bearer error="invalid_token"',
      });
    }
    const { success } = await env.MCP_LIMITER.limit({ key: principal.subject_id });
    if (!success) return json({ error: "rate_limited" }, 429, { "Retry-After": "60" });

    const readable = await readableMonitors(env, principal.subject_id);
    const handler = createMcpHandler(() => createServer(env, principal, readable, isAdmin(row) && ctx.auth.scope.includes(SCOPE_ADMIN)), {
      route: "/mcp",
      allowedHostnames: [new URL(env.PUBLIC_ORIGIN).hostname],
      // MCP clients in scope (ChatGPT, Claude, agents) call server-to-server; no browser CORS.
      corsOptions: false,
    });
    return handler(request, env, ctx);
  },
};
