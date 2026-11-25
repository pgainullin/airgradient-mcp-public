import { readableMonitors, resolveServiceToken } from "./auth/principals";
import type { Env } from "./env";
import { json } from "./http";
import { freshness, getMonitors } from "./mcp/queries";

/**
 * GET /status — pipeline status for unattended checks (uptime monitors, agents).
 * Requires a service token; reports only the monitors that identity is granted.
 */
export async function handleStatus(request: Request, env: Env): Promise<Response> {
  const header = request.headers.get("Authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const principal = token ? await resolveServiceToken(env, token) : null;
  if (!principal) return json({ error: "unauthorized" }, 401, { "WWW-Authenticate": 'Bearer realm="status"' });

  const monitors = await getMonitors(env, await readableMonitors(env, principal.subject_id));
  const items = monitors.map((m) => ({
    monitor_id: m.id,
    last_measured_at_utc: m.last_measured_at_utc,
    ...freshness(m.last_measured_at_utc),
    collector_backlog: m.collector_backlog,
    collector_oldest_pending_utc: m.collector_oldest_pending_utc,
  }));
  const healthy = items.length > 0 && items.every((i) => !i.stale);
  return json({ status: healthy ? "ok" : "degraded", monitors: items }, healthy ? 200 : 503);
}
