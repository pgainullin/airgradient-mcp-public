import type { Env } from "../env";
import {
  EVENT_MIN_DURATION_MINUTES,
  EVENT_THRESHOLDS,
  GAP_MINUTES,
  METRICS,
  METRIC_NAMES,
  STALE_AFTER_SECONDS,
  type MetricName,
} from "../metrics";
import { DAY, HOUR, MINUTE, isoUtc } from "../time";

export const RESOLUTIONS = ["raw", "5m", "15m", "1h", "1d"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];
const STEP_SECONDS: Record<Exclude<Resolution, "raw">, number> = { "5m": 300, "15m": 900, "1h": 3600, "1d": 86400 };

/** Longest window per query: raw-table queries are bounded tighter than hourly roll-ups. */
export const MAX_RAW_WINDOW_MS = 31 * DAY;
export const MAX_ROLLUP_WINDOW_MS = 731 * DAY;
export const PAGE_SIZE = 1000;

export interface MonitorRow {
  id: string;
  label: string;
  location: string | null;
  serial_no: string | null;
  model: string | null;
  firmware: string | null;
  last_measured_at_utc: string | null;
  last_received_at_utc: string | null;
  collector_version: string | null;
  collector_backlog: number | null;
  collector_oldest_pending_utc: string | null;
  collector_reported_at_utc: string | null;
}

export function freshness(lastMeasured: string | null, now = Date.now()) {
  if (!lastMeasured) return { age_seconds: null, stale: true, status: "no_data" as const };
  const age = Math.max(0, Math.round((now - Date.parse(lastMeasured)) / 1000));
  const stale = age > STALE_AFTER_SECONDS;
  return { age_seconds: age, stale, status: stale ? ("stale" as const) : ("fresh" as const) };
}

export async function getMonitors(env: Env, ids: Set<string>): Promise<MonitorRow[]> {
  if (ids.size === 0) return [];
  const { results } = await env.DB.prepare(
    `SELECT id, label, location, serial_no, model, firmware, last_measured_at_utc, last_received_at_utc,
            collector_version, collector_backlog, collector_oldest_pending_utc, collector_reported_at_utc
     FROM monitors WHERE enabled = 1 AND id IN (SELECT value FROM json_each(?)) ORDER BY id`,
  )
    .bind(JSON.stringify([...ids]))
    .all<MonitorRow>();
  return results;
}

type ReadingRow = { measured_at_utc: string; received_at_utc: string; raw_json: string | null } & Record<string, number | null>;

export async function latestReading(env: Env, monitorId: string): Promise<ReadingRow | null> {
  return env.DB.prepare(
    `SELECT * FROM readings WHERE monitor_id = ? ORDER BY measured_at_utc DESC LIMIT 1`,
  )
    .bind(monitorId)
    .first<ReadingRow>();
}

/** Which values the collector took from firmware-compensated fields, from the device JSON. */
export function compensationNotes(rawJson: string | null): string[] {
  if (!rawJson) return [];
  try {
    const raw = JSON.parse(rawJson) as Record<string, unknown>;
    const notes: string[] = [];
    if (typeof raw.atmpCompensated === "number") notes.push("temperature is the firmware-compensated value (atmpCompensated)");
    if (typeof raw.rhumCompensated === "number") notes.push("humidity is the firmware-compensated value (rhumCompensated)");
    if (typeof raw.pm02Compensated === "number") notes.push("PM2.5 is the firmware-compensated value (pm02Compensated)");
    return notes;
  } catch {
    return [];
  }
}

export function metricValues(row: Record<string, unknown> | null) {
  const out: Record<string, { value: number | null; unit: string }> = {};
  for (const name of METRIC_NAMES) {
    const { column, unit } = METRICS[name];
    const v = row?.[column];
    out[name] = { value: typeof v === "number" ? v : null, unit };
  }
  return out;
}

export interface HistoryPage {
  points: Record<string, unknown>[];
  next_cursor: string | null;
}

/**
 * History for one metric. `cursor` is the exclusive lower bound (a timestamp returned as
 * next_cursor by the previous page).
 */
export async function history(
  env: Env,
  monitorId: string,
  metric: MetricName,
  fromIso: string,
  toIso: string,
  resolution: Resolution,
  cursor: string | null,
): Promise<HistoryPage> {
  const column = METRICS[metric].column; // from a fixed map, never from user input
  // D1 binds JS numbers as REAL, so the bucket width is cast back to INTEGER: with a REAL divisor
  // epoch / step keeps its fraction and every reading becomes its own "bucket".
  const lower = cursor ?? fromIso;
  const lowerOp = cursor ? ">" : ">=";
  // Buckets are floored to their start, so the first one can begin before `from` while holding
  // in-window readings. The WHERE clause already bounds the readings; the bucket-level bound is
  // only for continuing after a cursor.
  const afterCursor = cursor ? "HAVING t > ?6" : "";
  let sql: string;
  let binds: unknown[];

  if (resolution === "raw") {
    sql = `SELECT measured_at_utc AS t, ${column} AS value FROM readings
           WHERE monitor_id = ?1 AND measured_at_utc ${lowerOp} ?2 AND measured_at_utc < ?3
           ORDER BY measured_at_utc LIMIT ?4`;
    binds = [monitorId, lower, toIso, PAGE_SIZE + 1];
  } else if (resolution === "5m" || resolution === "15m") {
    const step = STEP_SECONDS[resolution];
    sql = `SELECT strftime('%Y-%m-%dT%H:%M:%SZ', (unixepoch(measured_at_utc) / CAST(?5 AS INTEGER)) * CAST(?5 AS INTEGER), 'unixepoch') AS t,
                  avg(${column}) AS avg, min(${column}) AS min, max(${column}) AS max, count(${column}) AS samples
           FROM readings
           WHERE monitor_id = ?1 AND measured_at_utc >= ?2 AND measured_at_utc < ?3
           GROUP BY t ${afterCursor} ORDER BY t LIMIT ?4`;
    binds = cursor ? [monitorId, fromIso, toIso, PAGE_SIZE + 1, step, cursor] : [monitorId, fromIso, toIso, PAGE_SIZE + 1, step];
  } else {
    const step = STEP_SECONDS[resolution];
    // Weighted by the per-hour sample count so partial hours do not skew daily means.
    sql = `SELECT strftime('%Y-%m-%dT%H:%M:%SZ', (unixepoch(hour_utc) / CAST(?5 AS INTEGER)) * CAST(?5 AS INTEGER), 'unixepoch') AS t,
                  sum(${column}_avg * sample_count) / sum(CASE WHEN ${column}_avg IS NULL THEN 0 ELSE sample_count END) AS avg,
                  min(${column}_min) AS min, max(${column}_max) AS max,
                  sum(CASE WHEN ${column}_avg IS NULL THEN 0 ELSE sample_count END) AS samples
           FROM readings_hourly
           WHERE monitor_id = ?1 AND hour_utc >= ?2 AND hour_utc < ?3
           GROUP BY t ${afterCursor} ORDER BY t LIMIT ?4`;
    binds = cursor ? [monitorId, fromIso, toIso, PAGE_SIZE + 1, step, cursor] : [monitorId, fromIso, toIso, PAGE_SIZE + 1, step];
  }

  const { results } = await env.DB.prepare(sql).bind(...binds).all<Record<string, unknown>>();
  const more = results.length > PAGE_SIZE;
  const points = more ? results.slice(0, PAGE_SIZE) : results;
  for (const p of points) {
    for (const k of ["value", "avg", "min", "max"]) {
      if (typeof p[k] === "number") p[k] = Math.round((p[k] as number) * 100) / 100;
    }
  }
  return { points, next_cursor: more ? String(points[points.length - 1].t) : null };
}

export interface MetricSummary {
  unit: string;
  samples: number;
  avg: number | null;
  min: number | null;
  max: number | null;
  minutes_above?: Record<string, number>;
}

export async function summary(env: Env, monitorId: string, fromIso: string, toIso: string, useRollup: boolean) {
  const parts: string[] = [];
  for (const name of METRIC_NAMES) {
    const c = METRICS[name].column;
    if (useRollup) {
      parts.push(
        `sum(${c}_avg * sample_count) / nullif(sum(CASE WHEN ${c}_avg IS NULL THEN 0 ELSE sample_count END), 0) AS ${c}_avg`,
        `min(${c}_min) AS ${c}_min`, `max(${c}_max) AS ${c}_max`,
        `coalesce(sum(CASE WHEN ${c}_avg IS NULL THEN 0 ELSE sample_count END), 0) AS ${c}_n`,
      );
    } else {
      parts.push(`avg(${c}) AS ${c}_avg`, `min(${c}) AS ${c}_min`, `max(${c}) AS ${c}_max`, `count(${c}) AS ${c}_n`);
    }
  }
  for (const [i, th] of EVENT_THRESHOLDS.entries()) {
    if (!useRollup) parts.push(`sum(CASE WHEN ${METRICS[th.metric].column} > ${th.above} THEN 1 ELSE 0 END) AS th_${i}`);
  }
  const table = useRollup ? "readings_hourly" : "readings";
  const timeCol = useRollup ? "hour_utc" : "measured_at_utc";
  const countExpr = useRollup ? "coalesce(sum(sample_count), 0)" : "count(*)";
  const row = await env.DB.prepare(
    `SELECT ${countExpr} AS total, ${parts.join(", ")} FROM ${table}
     WHERE monitor_id = ?1 AND ${timeCol} >= ?2 AND ${timeCol} < ?3`,
  )
    .bind(monitorId, fromIso, toIso)
    .first<Record<string, number | null>>();

  const round = (v: number | null | undefined) => (typeof v === "number" ? Math.round(v * 100) / 100 : null);
  const metrics: Record<string, MetricSummary> = {};
  for (const name of METRIC_NAMES) {
    const c = METRICS[name].column;
    metrics[name] = {
      unit: METRICS[name].unit,
      samples: row?.[`${c}_n`] ?? 0,
      avg: round(row?.[`${c}_avg`]),
      min: round(row?.[`${c}_min`]),
      max: round(row?.[`${c}_max`]),
    };
  }
  if (!useRollup) {
    for (const [i, th] of EVENT_THRESHOLDS.entries()) {
      const m = metrics[th.metric];
      m.minutes_above ??= {};
      m.minutes_above[`${th.level}_above_${th.above}`] = row?.[`th_${i}`] ?? 0;
    }
  }
  const expected = Math.round((Date.parse(toIso) - Date.parse(fromIso)) / MINUTE);
  const total = row?.total ?? 0;
  return { total_samples: total, expected_samples: expected, coverage_pct: expected > 0 ? Math.round((total / expected) * 1000) / 10 : null, metrics };
}

export interface AirEvent {
  type: "threshold" | "data_gap";
  metric?: MetricName;
  level?: string;
  threshold?: number;
  unit?: string;
  start_utc: string;
  end_utc: string;
  duration_minutes: number;
  peak?: number;
}

export const MAX_EVENTS = 200;

export async function events(env: Env, monitorId: string, fromIso: string, toIso: string) {
  const watched = [...new Set(EVENT_THRESHOLDS.map((t) => t.metric))];
  const cols = watched.map((m) => METRICS[m].column);
  const { results } = await env.DB.prepare(
    `SELECT measured_at_utc, ${cols.join(", ")} FROM readings
     WHERE monitor_id = ?1 AND measured_at_utc >= ?2 AND measured_at_utc < ?3 ORDER BY measured_at_utc`,
  )
    .bind(monitorId, fromIso, toIso)
    .all<Record<string, number | null> & { measured_at_utc: string }>();

  const found: AirEvent[] = [];
  const open = new Map<number, { start: number; last: number; peak: number }>();
  const close = (i: number) => {
    const ep = open.get(i);
    if (!ep) return;
    open.delete(i);
    const th = EVENT_THRESHOLDS[i];
    const minutes = Math.round((ep.last - ep.start) / MINUTE) + 1;
    if (minutes < EVENT_MIN_DURATION_MINUTES) return;
    found.push({
      type: "threshold",
      metric: th.metric,
      level: th.level,
      threshold: th.above,
      unit: METRICS[th.metric].unit,
      start_utc: isoUtc(ep.start),
      end_utc: isoUtc(ep.last + MINUTE),
      duration_minutes: minutes,
      peak: ep.peak,
    });
  };

  let prev: number | null = null;
  for (const r of results) {
    const t = Date.parse(r.measured_at_utc);
    if (prev !== null && t - prev > GAP_MINUTES * MINUTE) {
      for (const i of [...open.keys()]) close(i);
      found.push({ type: "data_gap", start_utc: isoUtc(prev + MINUTE), end_utc: isoUtc(t), duration_minutes: Math.round((t - prev) / MINUTE) - 1 });
    }
    for (const [i, th] of EVENT_THRESHOLDS.entries()) {
      const v = r[METRICS[th.metric].column];
      if (typeof v === "number" && v > th.above) {
        const ep = open.get(i);
        if (ep) {
          ep.last = t;
          ep.peak = Math.max(ep.peak, v);
        } else open.set(i, { start: t, last: t, peak: v });
      } else close(i);
    }
    prev = t;
  }
  for (const i of [...open.keys()]) close(i);

  found.sort((a, b) => a.start_utc.localeCompare(b.start_utc));
  return { events: found.slice(0, MAX_EVENTS), truncated: found.length > MAX_EVENTS, readings_scanned: results.length };
}

export async function readingsInLastHour(env: Env, monitorId: string, now = Date.now()): Promise<number> {
  const row = await env.DB.prepare(`SELECT count(*) AS n FROM readings WHERE monitor_id = ? AND measured_at_utc >= ?`)
    .bind(monitorId, isoUtc(now - HOUR))
    .first<{ n: number }>();
  return row?.n ?? 0;
}
