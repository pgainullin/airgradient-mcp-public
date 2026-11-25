import { retentionDays, type Env } from "./env";
import { METRICS, METRIC_NAMES } from "./metrics";
import { DAY, HOUR, MINUTE, floorTo, isoUtc } from "./time";

export const CRON_FREQUENT = "*/5 * * * *";
export const CRON_DAILY = "23 3 * * *";

/** Alert when the newest reading is older than this, or the collector backlog spans longer. */
export const ALERT_STALE_MS = 5 * MINUTE;
export const ALERT_BACKLOG_MS = 10 * MINUTE;
const ALERT_REPEAT_MS = HOUR;

export async function runScheduled(cron: string, env: Env, now = Date.now()): Promise<void> {
  if (cron === CRON_DAILY) {
    await applyRetention(env, now);
    return;
  }
  await rollUpHours(env, now);
  await checkAlerts(env, now);
}

async function getState(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT value FROM job_state WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

function setState(env: Env, key: string, value: string) {
  return env.DB.prepare("INSERT INTO job_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(key, value);
}

const ROLLUP_SQL = (() => {
  const exprs = METRIC_NAMES.flatMap((n) => {
    const c = METRICS[n].column;
    return [`avg(r.${c})`, `min(r.${c})`, `max(r.${c})`];
  });
  const names = METRIC_NAMES.flatMap((n) => {
    const c = METRICS[n].column;
    return [`${c}_avg`, `${c}_min`, `${c}_max`];
  });
  // Touched hours come from the received_at index; each is then read by primary-key range.
  return `WITH touched AS (
            SELECT DISTINCT monitor_id, substr(measured_at_utc, 1, 13) || ':00:00Z' AS hour
            FROM readings WHERE received_at_utc >= ?1 AND received_at_utc < ?2)
          INSERT OR REPLACE INTO readings_hourly (monitor_id, hour_utc, sample_count, ${names.join(", ")})
          SELECT t.monitor_id, t.hour, count(*), ${exprs.join(", ")}
          FROM touched t JOIN readings r
            ON r.monitor_id = t.monitor_id
           AND r.measured_at_utc >= t.hour
           AND r.measured_at_utc < strftime('%Y-%m-%dT%H:%M:%SZ', unixepoch(t.hour) + 3600, 'unixepoch')
          GROUP BY t.monitor_id, t.hour`;
})();

/**
 * Recomputes every hour that received readings since the last run, so late replays from the
 * collector's outbox land in the roll-ups too. Returns the number of hours rewritten.
 */
export async function rollUpHours(env: Env, now = Date.now()): Promise<number> {
  // No watermark yet (first run): roll up everything.
  const watermark = (await getState(env, "rollup_watermark")) ?? "1970-01-01T00:00:00Z";
  const runStart = isoUtc(now);
  const [result] = await env.DB.batch([
    env.DB.prepare(ROLLUP_SQL).bind(watermark, runStart),
    setState(env, "rollup_watermark", runStart),
  ]);
  return result.meta.changes ?? 0;
}

export async function applyRetention(env: Env, now = Date.now()): Promise<void> {
  const days = retentionDays(env);
  const rawCutoff = isoUtc(floorTo(now - days.raw * DAY, HOUR));
  const hourlyCutoff = isoUtc(floorTo(now - days.hourly * DAY, HOUR));
  const auditCutoff = isoUtc(now - days.audit * DAY);
  // Make sure everything about to be deleted has been rolled up first.
  await rollUpHours(env, now);
  const { results: monitors } = await env.DB.prepare("SELECT id FROM monitors").all<{ id: string }>();
  await env.DB.batch([
    ...monitors.map((m) => env.DB.prepare("DELETE FROM readings WHERE monitor_id = ? AND measured_at_utc < ?").bind(m.id, rawCutoff)),
    ...monitors.map((m) => env.DB.prepare("DELETE FROM readings_hourly WHERE monitor_id = ? AND hour_utc < ?").bind(m.id, hourlyCutoff)),
    env.DB.prepare("DELETE FROM audit_events WHERE time < ?").bind(auditCutoff),
  ]);
}

interface AlertState {
  since: string;
  notified: string;
}

export async function checkAlerts(env: Env, now = Date.now(), notify = sendAlert): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT id, label, last_measured_at_utc, collector_oldest_pending_utc, collector_reported_at_utc FROM monitors WHERE enabled = 1",
  ).all<{ id: string; label: string; last_measured_at_utc: string | null; collector_oldest_pending_utc: string | null; collector_reported_at_utc: string | null }>();

  const sent: string[] = [];
  for (const m of results) {
    const last = m.last_measured_at_utc ? Date.parse(m.last_measured_at_utc) : null;
    const stale = last === null || now - last > ALERT_STALE_MS;
    const backlogMs =
      m.collector_oldest_pending_utc && m.collector_reported_at_utc
        ? Date.parse(m.collector_reported_at_utc) - Date.parse(m.collector_oldest_pending_utc)
        : 0;
    const checks = [
      {
        kind: "stale",
        firing: stale,
        text: last === null ? `${m.label}: no readings received yet` : `${m.label}: latest reading is ${Math.round((now - last) / MINUTE)} min old (${m.last_measured_at_utc})`,
      },
      {
        kind: "backlog",
        firing: backlogMs > ALERT_BACKLOG_MS,
        text: `${m.label}: collector backlog spans ${Math.round(backlogMs / MINUTE)} min (oldest pending ${m.collector_oldest_pending_utc})`,
      },
    ];
    for (const c of checks) {
      const key = `alert:${m.id}:${c.kind}`;
      const raw = await getState(env, key);
      const state = raw ? (JSON.parse(raw) as AlertState) : null;
      if (c.firing && (!state || now - Date.parse(state.notified) >= ALERT_REPEAT_MS)) {
        await notify(env, `ALERT ${c.text}`);
        sent.push(`${key}:firing`);
        await setState(env, key, JSON.stringify({ since: state?.since ?? isoUtc(now), notified: isoUtc(now) })).run();
      } else if (!c.firing && state) {
        await notify(env, `RESOLVED ${m.label}: ${c.kind} cleared (since ${state.since})`);
        sent.push(`${key}:resolved`);
        await env.DB.prepare("DELETE FROM job_state WHERE key = ?").bind(key).run();
      }
    }
  }
  return sent;
}

async function sendAlert(env: Env, text: string): Promise<void> {
  console.error(JSON.stringify({ alert: text }));
  if (!env.ALERT_WEBHOOK_URL) return;
  try {
    // Plain-text body suits ntfy; Slack-style webhooks read the `text` field of a JSON body.
    const isNtfy = /ntfy/.test(new URL(env.ALERT_WEBHOOK_URL).hostname);
    await fetch(env.ALERT_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": isNtfy ? "text/plain" : "application/json" },
      body: isNtfy ? text : JSON.stringify({ text }),
    });
  } catch (err) {
    console.error("alert webhook failed", err);
  }
}
