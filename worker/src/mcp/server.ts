import { McpServer } from "@modelcontextprotocol/server";
import { AdminError, registerAdminTools } from "./admin";
import { z } from "zod";
import { audit } from "../audit";
import { retentionDays, type Env, type Principal } from "../env";
import { EVENT_THRESHOLDS, METRICS, METRIC_NAMES, SOURCE, STALE_AFTER_SECONDS } from "../metrics";
import { NeaUnavailable, REGIONS, outdoorAirQuality } from "../outdoor/nea";
import { DAY, HOUR, isoUtc, parseIsoUtc } from "../time";
import {
  MAX_RAW_WINDOW_MS,
  MAX_ROLLUP_WINDOW_MS,
  RESOLUTIONS,
  compensationNotes,
  events,
  freshness,
  getMonitors,
  history,
  latestReading,
  metricValues,
  readingsInLastHour,
  summary,
} from "./queries";

export const SERVER_VERSION = "1.0.0";

const monitorId = z.string().min(1).max(63).describe("Monitor id from list_monitors, e.g. \"living-room\"");
const isoTime = (what: string) =>
  z.string().max(40).optional().describe(`${what} as ISO 8601 with offset, e.g. 2026-10-14T06:00:00Z`);

class ToolError extends Error {}

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], structuredContent: data };
}

function fail(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

function resolveWindow(from: string | undefined, to: string | undefined, defaultSpan: number, maxSpan: number) {
  const now = Date.now();
  const toMs = to ? parseIsoUtc(to) : now;
  if (toMs === null) throw new ToolError(`"to" is not a valid ISO 8601 timestamp with offset: ${to}`);
  const fromMs = from ? parseIsoUtc(from) : Math.min(toMs, now) - defaultSpan;
  if (fromMs === null) throw new ToolError(`"from" is not a valid ISO 8601 timestamp with offset: ${from}`);
  const end = Math.min(toMs, now);
  if (fromMs >= end) throw new ToolError(`"from" must be earlier than "to" (and than now).`);
  if (end - fromMs > maxSpan) {
    throw new ToolError(`Window is too long: at most ${Math.round(maxSpan / DAY)} days for this query. Narrow it or use a coarser resolution.`);
  }
  return { fromIso: isoUtc(fromMs), toIso: isoUtc(end), fromMs, toMs: end };
}

/**
 * One server per request: tools close over the caller's identity and the monitors they may read,
 * both loaded fresh from D1 so disabling a principal or removing a grant takes effect immediately.
 */
export function createServer(env: Env, principal: Principal, readable: Set<string>, admin = false) {
  const server = new McpServer({ name: "airgradient-air-quality", version: SERVER_VERSION });
  const RAW_RETENTION_MS = retentionDays(env).raw * DAY;

  /** Run a tool body with authorisation, audit and uniform error handling. */
  async function guarded(tool: string, monitor: string | null, body: () => Promise<Record<string, unknown>>, detail?: Record<string, unknown>) {
    if (monitor !== null && !readable.has(monitor)) {
      await audit(env, { subject_id: principal.subject_id, action: `tool:${tool}`, monitor_id: monitor, outcome: "denied" });
      // Same message for unknown and forbidden monitors, so ids cannot be probed.
      return fail(`Monitor "${monitor}" was not found or you do not have access to it. Call list_monitors.`);
    }
    try {
      const data = await body();
      await audit(env, { subject_id: principal.subject_id, action: `tool:${tool}`, monitor_id: monitor, outcome: "allowed", detail });
      return ok(data);
    } catch (err) {
      if (err instanceof ToolError || err instanceof AdminError) {
        if (err instanceof AdminError) {
          await audit(env, { subject_id: principal.subject_id, action: `tool:${tool}`, outcome: "denied", detail: { ...detail, reason: err.message } });
        }
        return fail(err.message);
      }
      console.error(`tool ${tool} failed`, err);
      await audit(env, { subject_id: principal.subject_id, action: `tool:${tool}`, monitor_id: monitor, outcome: "error" });
      return fail("Internal error while reading air-quality data.");
    }
  }

  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.registerTool(
    "list_monitors",
    {
      title: "List air-quality monitors",
      description: "Lists the air-quality monitors you can read, with location, device details and data freshness.",
      inputSchema: z.object({}),
      annotations: readOnly,
    },
    async () =>
      guarded("list_monitors", null, async () => {
        const monitors = await getMonitors(env, readable);
        return {
          monitors: monitors.map((m) => ({
            monitor_id: m.id,
            label: m.label,
            location: m.location,
            model: m.model,
            firmware: m.firmware,
            last_measured_at_utc: m.last_measured_at_utc,
            ...freshness(m.last_measured_at_utc),
          })),
        };
      }),
  );

  server.registerTool(
    "get_current_air_quality",
    {
      title: "Current air quality",
      description: `Latest reading for a monitor: CO2, PM1/PM2.5/PM10, temperature, humidity, VOC and NOx indices, with units. A reading older than ${STALE_AFTER_SECONDS / 60} minutes is marked stale. Missing sensor values are null, never estimated.`,
      inputSchema: z.object({ monitor_id: monitorId }),
      annotations: readOnly,
    },
    async ({ monitor_id }) =>
      guarded("get_current_air_quality", monitor_id, async () => {
        const row = await latestReading(env, monitor_id);
        const f = freshness(row?.measured_at_utc ?? null);
        return {
          monitor_id,
          measured_at_utc: row?.measured_at_utc ?? null,
          received_at_utc: row?.received_at_utc ?? null,
          ...f,
          stale_after_seconds: STALE_AFTER_SECONDS,
          values: metricValues(row),
          notes: [
            ...(f.stale && row ? [`STALE: last reading is ${f.age_seconds} s old; current conditions are unknown.`] : []),
            ...(!row ? ["No readings have been received for this monitor."] : []),
            ...compensationNotes(row?.raw_json ?? null),
          ],
          source: SOURCE,
        };
      }),
  );

  server.registerTool(
    "get_air_quality_history",
    {
      title: "Air-quality history",
      description:
        "Time series for one metric. resolution=raw returns 1-minute readings (window up to 31 days, last 90 days only); 5m/15m return averages from raw data (up to 31 days); 1h/1d come from hourly roll-ups (up to 2 years). Results are paged at 1000 points: pass next_cursor back as cursor. Default window: last 24 hours.",
      inputSchema: z.object({
        monitor_id: monitorId,
        metric: z.enum(METRIC_NAMES).describe("Which quantity to return"),
        from: isoTime("Start (inclusive)"),
        to: isoTime("End (exclusive); defaults to now"),
        resolution: z.enum(RESOLUTIONS).default("15m"),
        cursor: z.string().max(40).optional().describe("next_cursor from the previous page"),
      }),
      annotations: readOnly,
    },
    async ({ monitor_id, metric, from, to, resolution, cursor }) =>
      guarded("get_air_quality_history", monitor_id, async () => {
        const fromRaw = resolution === "raw" || resolution === "5m" || resolution === "15m";
        const w = resolveWindow(from, to, DAY, fromRaw ? MAX_RAW_WINDOW_MS : MAX_ROLLUP_WINDOW_MS);
        if (cursor !== undefined && (parseIsoUtc(cursor) === null || cursor < w.fromIso || cursor >= w.toIso)) {
          throw new ToolError("cursor is not valid for this window; repeat the query without it.");
        }
        const page = await history(env, monitor_id, metric, w.fromIso, w.toIso, resolution, cursor ?? null);
        const notes: string[] = [];
        if (fromRaw && w.fromMs < Date.now() - RAW_RETENTION_MS) {
          notes.push(`Raw readings are kept for ${retentionDays(env).raw} days; earlier parts of this window have no data at this resolution. Use 1h or 1d.`);
        }
        if (page.points.length === 0) notes.push("No readings in this window.");
        return {
          monitor_id,
          metric,
          unit: METRICS[metric].unit,
          resolution,
          from_utc: w.fromIso,
          to_utc: w.toIso,
          point_format: resolution === "raw" ? "{t, value}" : "{t (bucket start), avg, min, max, samples}",
          points: page.points,
          next_cursor: page.next_cursor,
          notes,
          source: SOURCE,
        };
      }),
  );

  server.registerTool(
    "get_air_quality_summary",
    {
      title: "Air-quality summary",
      description:
        "Average, minimum and maximum of every metric over a window, with sample coverage and minutes above the event thresholds. Windows up to 31 days use 1-minute data; longer windows (up to 2 years) use hourly roll-ups and omit minutes-above counts. Default: last 24 hours.",
      inputSchema: z.object({ monitor_id: monitorId, from: isoTime("Start (inclusive)"), to: isoTime("End (exclusive); defaults to now") }),
      annotations: readOnly,
    },
    async ({ monitor_id, from, to }) =>
      guarded("get_air_quality_summary", monitor_id, async () => {
        const w = resolveWindow(from, to, DAY, MAX_ROLLUP_WINDOW_MS);
        const useRollup = w.toMs - w.fromMs > MAX_RAW_WINDOW_MS || w.fromMs < Date.now() - RAW_RETENTION_MS;
        const s = await summary(env, monitor_id, w.fromIso, w.toIso, useRollup);
        return {
          monitor_id,
          from_utc: w.fromIso,
          to_utc: w.toIso,
          data: useRollup ? "hourly roll-ups" : "1-minute readings",
          ...s,
          thresholds: useRollup ? undefined : EVENT_THRESHOLDS,
          source: SOURCE,
        };
      }),
  );

  server.registerTool(
    "get_air_quality_events",
    {
      title: "Air-quality events",
      description:
        "Episodes where CO2, PM2.5, VOC or NOx stayed above configured thresholds for at least 5 minutes, plus gaps in the data longer than 5 minutes. Window up to 31 days; default last 7 days. Thresholds are guidance levels, not medical advice.",
      inputSchema: z.object({ monitor_id: monitorId, from: isoTime("Start (inclusive)"), to: isoTime("End (exclusive); defaults to now") }),
      annotations: readOnly,
    },
    async ({ monitor_id, from, to }) =>
      guarded("get_air_quality_events", monitor_id, async () => {
        const w = resolveWindow(from, to, 7 * DAY, MAX_RAW_WINDOW_MS);
        const e = await events(env, monitor_id, w.fromIso, w.toIso);
        return { monitor_id, from_utc: w.fromIso, to_utc: w.toIso, thresholds: EVENT_THRESHOLDS, ...e, source: SOURCE };
      }),
  );

  server.registerTool(
    "get_monitor_status",
    {
      title: "Monitor status",
      description: "Health of a monitor's data pipeline: last reading and arrival times, staleness, device firmware, and the home collector's reported backlog.",
      inputSchema: z.object({ monitor_id: monitorId }),
      annotations: readOnly,
    },
    async ({ monitor_id }) =>
      guarded("get_monitor_status", monitor_id, async () => {
        const [m] = await getMonitors(env, new Set([monitor_id]));
        if (!m) throw new ToolError(`Monitor "${monitor_id}" was not found or you do not have access to it.`);
        const lastHour = await readingsInLastHour(env, monitor_id);
        return {
          monitor_id,
          label: m.label,
          location: m.location,
          device: { model: m.model, serial_no: m.serial_no, firmware: m.firmware },
          last_measured_at_utc: m.last_measured_at_utc,
          last_received_at_utc: m.last_received_at_utc,
          ...freshness(m.last_measured_at_utc),
          readings_last_hour: lastHour,
          expected_readings_per_hour: HOUR / 60_000,
          collector: {
            version: m.collector_version,
            reported_at_utc: m.collector_reported_at_utc,
            backlog_readings: m.collector_backlog,
            oldest_pending_utc: m.collector_oldest_pending_utc,
          },
        };
      }),
  );

  // Singapore-only; enabled with OUTDOOR_SG_NEA = "true".
  if (env.OUTDOOR_SG_NEA === "true") server.registerTool(
    "get_outdoor_air_quality",
    {
      title: "Outdoor air quality (Singapore, NEA)",
      description:
        "Current outdoor air quality in Singapore from the National Environment Agency: 24-hour PSI with its descriptor, 1-hour PM2.5 with NEA's band, and 24-hour PM2.5/PM10, NO2, SO2, O3 and CO, per region. NEA updates hourly, so values can be up to about an hour old; `stale` is true if NEA has missed its schedule. Use it to compare indoor readings with outside air. Omit `region` for all five regions.",
      inputSchema: z.object({
        region: z.enum(REGIONS).optional().describe("north, south, east, west or central; omit for all"),
      }),
      annotations: { ...readOnly, openWorldHint: true },
    },
    async ({ region }) =>
      guarded("get_outdoor_air_quality", null, async () => {
        try {
          return await outdoorAirQuality(region ? [region] : REGIONS);
        } catch (err) {
          if (err instanceof NeaUnavailable) {
            console.warn(err.message);
            // ToolErrors are not audited by guarded(); an upstream outage should be, like other failures.
            await audit(env, { subject_id: principal.subject_id, action: "tool:get_outdoor_air_quality", outcome: "error", detail: { reason: "nea_unavailable", message: err.message } });
            throw new ToolError("NEA outdoor data is unavailable right now; no outdoor values are reported. Try again in a few minutes.");
          }
          throw err;
        }
      }),
  );

  if (admin) registerAdminTools(server, env, principal, readable, guarded);
  return server;
}
