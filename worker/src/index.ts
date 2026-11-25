import { OAuthError, OAuthProvider, type OAuthProviderOptions } from "@cloudflare/workers-oauth-provider";
import { SCOPE_ADMIN, SCOPE_READ, handleAuthorize, handleCallback } from "./auth/authorize";
import { getPrincipal, resolveServiceToken } from "./auth/principals";
import type { Env } from "./env";
import { json } from "./http";
import { handleIngest } from "./ingest";
import { mcpApiHandler } from "./mcp/handler";
import { handleStatus } from "./status";
import { runScheduled } from "./scheduled";

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    switch (pathname) {
      case "/authorize":
        return handleAuthorize(request, env);
      case "/oauth/callback":
        return handleCallback(request, env);
      case "/ingest":
        return handleIngest(request, env);
      case "/health":
        return json({ status: "ok" });
      case "/status":
        return handleStatus(request, env);
      case "/":
        return new Response("AirGradient air-quality MCP server. MCP endpoint: /mcp\n", {
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
        });
      default:
        return json({ error: "not_found" }, 404);
    }
  },
};

function providerOptions(env: Env): OAuthProviderOptions<Env> {
  const origin = env.PUBLIC_ORIGIN;
  return {
    apiRoute: "/mcp",
    apiHandler: mcpApiHandler as unknown as OAuthProviderOptions<Env>["apiHandler"],
    defaultHandler: defaultHandler as unknown as OAuthProviderOptions<Env>["defaultHandler"],
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [SCOPE_READ, SCOPE_ADMIN],
    requiredScopes: [SCOPE_READ],
    resourceMetadata: {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      resource_name: "AirGradient air quality",
    },
    // Short-lived access tokens; refresh re-checks the allowlist (below).
    accessTokenTTL: 15 * 60,
    refreshTokenTTL: 30 * 24 * 3600,
    refreshTokenIdleTTL: 7 * 24 * 3600,
    tokenExchangeCallback: async ({ grantType, props, env }) => {
      if (grantType !== "refresh_token") return;
      const row = await getPrincipal(env, props?.subject_id);
      if (!row || !row.enabled || row.kind !== "human") {
        // invalid_grant makes the library revoke this grant and all its tokens.
        throw new OAuthError("invalid_grant", { description: "This identity is no longer allowed." });
      }
    },
    resolveExternalToken: async ({ token, env }) => {
      const principal = await resolveServiceToken(env, token);
      return principal ? { props: principal, audience: `${env.PUBLIC_ORIGIN}/mcp` } : null;
    },
    onError: ({ code, status, internal }) => {
      console.warn(JSON.stringify({ oauth_error: code, status, category: internal?.category, reason: internal?.reason }));
    },
  };
}

let provider: { origin: string; instance: OAuthProvider<Env> } | null = null;

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (provider?.origin !== env.PUBLIC_ORIGIN) {
      provider = { origin: env.PUBLIC_ORIGIN, instance: new OAuthProvider<Env>(providerOptions(env)) };
    }
    return provider.instance.fetch(request, env, ctx);
  },
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runScheduled(controller.cron, env));
  },
} satisfies ExportedHandler<Env>;
