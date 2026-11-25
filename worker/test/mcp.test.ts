import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { isoUtc } from "../src/time";
import { AGENT_TOKEN, BED_AGENT_TOKEN, EXPIRED_TOKEN, appEnv, call, ingest, mcp, reading, seed, tool } from "./helpers";

async function fill(minutes: number, fn: (i: number) => Record<string, unknown> = () => ({}), monitor = "living-room") {
  const keyId = monitor === "bedroom" ? "bed-key" : "lr-key";
  for (let start = minutes - 1; start >= 0; start -= 500) {
    const batch = [];
    for (let i = start; i > start - 500 && i >= 0; i--) batch.push(reading(i, fn(i)));
    const res = await ingest({ monitor_id: monitor, readings: batch }, { keyId });
    expect(res.status).toBe(200);
  }
}

describe("discovery and authentication", () => {
  beforeEach(seed);

  it("challenges unauthenticated requests with protected-resource metadata", async () => {
    const { res } = await mcp(null, "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
    expect(res.headers.get("WWW-Authenticate")).toContain("/.well-known/oauth-protected-resource/mcp");
  });

  it("publishes RFC 9728 and RFC 8414 metadata", async () => {
    const prm: any = await (await call("/.well-known/oauth-protected-resource/mcp")).json();
    expect(prm.resource).toBe("http://localhost:8787/mcp");
    expect(prm.authorization_servers).toEqual(["http://localhost:8787"]);
    expect(prm.scopes_supported).toEqual(["air:read"]);
    const as: any = await (await call("/.well-known/oauth-authorization-server")).json();
    expect(as.code_challenge_methods_supported).toContain("S256");
    expect(as.registration_endpoint).toBe("http://localhost:8787/oauth/register");
    expect(as.authorization_endpoint).toBe("http://localhost:8787/authorize");
  });

  it("rejects unknown, malformed and expired service tokens", async () => {
    for (const token of [EXPIRED_TOKEN, `agsvc_agentcred01_${"x".repeat(43)}`, "garbage"]) {
      const { res } = await mcp(token, "tools/list");
      expect(res.status, token).toBe(401);
    }
  });

  it("revoking a credential or disabling a principal takes effect on the next request (acceptance C)", async () => {
    expect((await mcp(AGENT_TOKEN, "tools/list")).res.status).toBe(200);
    await env.DB.prepare("UPDATE service_credentials SET enabled = 0 WHERE credential_id = 'agentcred01'").run();
    expect((await mcp(AGENT_TOKEN, "tools/list")).res.status).toBe(401);
    await env.DB.prepare("UPDATE service_credentials SET enabled = 1 WHERE credential_id = 'agentcred01'").run();
    await env.DB.prepare("UPDATE principals SET enabled = 0 WHERE subject_id = 'svc-agent'").run();
    expect((await mcp(AGENT_TOKEN, "tools/list")).res.status).toBe(401);
  });

  it("/health is generic; /status needs a service token", async () => {
    expect(await (await call("/health")).json()).toEqual({ status: "ok" });
    expect((await call("/status")).status).toBe(401);
    await fill(2);
    const res = await call("/status", { headers: { Authorization: `Bearer ${AGENT_TOKEN}` } });
    const body: any = await res.json();
    expect(res.status).toBe(200);
    expect(body.monitors.map((m: any) => m.monitor_id)).toEqual(["living-room"]);
  });
});

describe("tools", () => {
  beforeEach(seed);

  it("lists all seven read-only tools", async () => {
    const { body } = await mcp(AGENT_TOKEN, "tools/list");
    const tools = body.result.tools;
    expect(tools.map((t: any) => t.name).sort()).toEqual([
      "get_air_quality_events",
      "get_air_quality_history",
      "get_air_quality_summary",
      "get_current_air_quality",
      "get_monitor_status",
      "get_outdoor_air_quality",
      "list_monitors",
    ]);
    expect(tools.every((t: any) => t.annotations?.readOnlyHint === true)).toBe(true);
  });

  it("list_monitors returns only granted, enabled monitors", async () => {
    const { data } = await tool(AGENT_TOKEN, "list_monitors");
    expect(data.monitors.map((m: any) => m.monitor_id)).toEqual(["living-room"]);
  });

  it("denies cross-monitor access identically for forbidden and unknown monitors (acceptance C)", async () => {
    await fill(1, () => ({}), "bedroom");
    const forbidden = await tool(AGENT_TOKEN, "get_current_air_quality", { monitor_id: "bedroom" });
    const unknown = await tool(AGENT_TOKEN, "get_current_air_quality", { monitor_id: "garage" });
    const disabled = await tool(AGENT_TOKEN, "get_current_air_quality", { monitor_id: "office" });
    for (const r of [forbidden, unknown, disabled]) expect(r.isError).toBe(true);
    expect(forbidden.text.replace("bedroom", "X")).toBe(unknown.text.replace("garage", "X"));
    const ok = await tool(BED_AGENT_TOKEN, "get_current_air_quality", { monitor_id: "bedroom" });
    expect(ok.isError).toBe(false);
    const audit = await env.DB.prepare("SELECT outcome FROM audit_events WHERE monitor_id = 'bedroom' AND subject_id = 'svc-agent'").first<any>();
    expect(audit.outcome).toBe("denied");
  });

  it("current reading has units, freshness, source; missing sensors are null (acceptance E)", async () => {
    await fill(1, () => ({ nox_index: null, raw: { rco2: 600, atmpCompensated: 21.5 } }));
    const { data } = await tool(AGENT_TOKEN, "get_current_air_quality", { monitor_id: "living-room" });
    expect(data.stale).toBe(false);
    expect(data.status).toBe("fresh");
    expect(data.values.co2).toEqual({ value: 600, unit: "ppm" });
    expect(data.values.nox_index.value).toBeNull();
    expect(data.measured_at_utc).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(data.notes.join(" ")).toContain("atmpCompensated");
    expect(data.source).toContain("AirGradient");
  });

  it("marks a reading older than 3 minutes as stale (acceptance E)", async () => {
    const res = await ingest({ monitor_id: "living-room", readings: [reading(4)] });
    expect(res.status).toBe(200);
    const { data } = await tool(AGENT_TOKEN, "get_current_air_quality", { monitor_id: "living-room" });
    expect(data.stale).toBe(true);
    expect(data.notes[0]).toMatch(/^STALE/);
  });

  it("reports no_data for a monitor without readings", async () => {
    const { data } = await tool(AGENT_TOKEN, "get_current_air_quality", { monitor_id: "living-room" });
    expect(data.status).toBe("no_data");
    expect(data.values.co2.value).toBeNull();
  });

  it("history pages raw data with a cursor", async () => {
    await fill(1500);
    const from = isoUtc(Date.now() - 1500 * 60_000 - 60_000);
    const p1 = await tool(AGENT_TOKEN, "get_air_quality_history", { monitor_id: "living-room", metric: "co2", resolution: "raw", from });
    expect(p1.data.points).toHaveLength(1000);
    expect(p1.data.next_cursor).toBe(p1.data.points[999].t);
    const p2 = await tool(AGENT_TOKEN, "get_air_quality_history", { monitor_id: "living-room", metric: "co2", resolution: "raw", from, cursor: p1.data.next_cursor });
    expect(p2.data.points).toHaveLength(500);
    expect(p2.data.next_cursor).toBeNull();
    expect(p2.data.points[0].t > p1.data.points[999].t).toBe(true);
  });

  it("history aggregates into buckets", async () => {
    await fill(30, (i) => ({ co2_ppm: 600 + i }));
    const { data } = await tool(AGENT_TOKEN, "get_air_quality_history", { monitor_id: "living-room", metric: "co2", resolution: "15m" });
    const total = data.points.reduce((n: number, p: any) => n + p.samples, 0);
    expect(total).toBe(30);
    expect(data.unit).toBe("ppm");
    expect(data.points[0]).toHaveProperty("avg");
    // 30 consecutive minutes span at most 3 quarter-hours; every bucket starts on a quarter-hour.
    expect(data.points.length).toBeLessThanOrEqual(3);
    for (const p of data.points) expect(p.t).toMatch(/T\d{2}:(00|15|30|45):00Z$/);
    expect(Math.max(...data.points.map((p: any) => p.samples))).toBeGreaterThanOrEqual(10);
  });

  it("keeps the first partial bucket when `from` is not on a bucket boundary", async () => {
    // Fixed layout relative to a quarter-hour Q in the recent past, independent of wall-clock time:
    // readings at Q+7, Q+8, Q+9 (the partial first bucket) and Q+16, Q+17; window Q+5 .. Q+20.
    const Q = Math.floor(Date.now() / 900_000) * 900_000 - 2 * 900_000;
    const at = (m: number) => isoUtc(Q + m * 60_000);
    const rows = [7, 8, 9, 16, 17].map((m) => ({ t: at(m) }));
    await env.DB.prepare(
      `INSERT INTO readings (monitor_id, measured_at_utc, received_at_utc, co2_ppm)
       SELECT 'living-room', json_extract(value, '$.t'), json_extract(value, '$.t'), 700 FROM json_each(?)`,
    ).bind(JSON.stringify(rows)).run();
    const { data } = await tool(AGENT_TOKEN, "get_air_quality_history", {
      monitor_id: "living-room", metric: "co2", resolution: "15m", from: at(5), to: at(20),
    });
    expect(data.points.map((p: any) => [p.t, p.samples])).toEqual([[at(0), 3], [at(15), 2]]);
  });

  it("pages through aggregated history without repeating or skipping buckets", async () => {
    // 5,200 minutes at 5-minute buckets is ~1,040 buckets: more than one 1,000-point page.
    // Written straight to D1: this test is about paging, and 11 ingest calls would trip the
    // per-key ingest rate limit shared with the other tests.
    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    const rows = Array.from({ length: 5200 }, (_, i) => ({ t: isoUtc(minute - i * 60_000) }));
    await env.DB.prepare(
      `INSERT INTO readings (monitor_id, measured_at_utc, received_at_utc, co2_ppm)
       SELECT 'living-room', json_extract(value, '$.t'), json_extract(value, '$.t'), 600 FROM json_each(?)`,
    ).bind(JSON.stringify(rows)).run();
    const from = isoUtc(minute - 5199 * 60_000 - 30_000);
    const args = { monitor_id: "living-room", metric: "co2", resolution: "5m", from };
    const all: any[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (let i = 0; i < 5; i++) {
      pages++;
      const { data } = await tool(AGENT_TOKEN, "get_air_quality_history", cursor ? { ...args, cursor } : args);
      all.push(...data.points);
      cursor = data.next_cursor;
      if (!cursor) break;
    }
    expect(pages).toBe(2);
    expect(new Set(all.map((p) => p.t)).size).toBe(all.length);
    expect(all.reduce((n, p) => n + p.samples, 0)).toBe(5200);
  });

  it("daily history groups hourly roll-ups into calendar days", async () => {
    const { rollUpHours } = await import("../src/scheduled");
    // One reading per hour for 50 hours, then roll up.
    const batch = Array.from({ length: 50 }, (_, h) => reading(h * 60 + 1, { co2_ppm: 700 + h }));
    expect((await ingest({ monitor_id: "living-room", readings: batch })).status).toBe(200);
    await rollUpHours(appEnv, Date.now() + 2000);
    const { data } = await tool(AGENT_TOKEN, "get_air_quality_history", {
      monitor_id: "living-room", metric: "co2", resolution: "1d", from: isoUtc(Date.now() - 4 * 86400_000),
    });
    expect(data.points.length).toBeGreaterThanOrEqual(3); // 50 h touches 3 or 4 UTC days
    expect(data.points.length).toBeLessThanOrEqual(4);
    for (const p of data.points) expect(p.t).toMatch(/T00:00:00Z$/);
    expect(data.points.reduce((n: number, p: any) => n + p.samples, 0)).toBe(50);
  });

  it("enforces time-window limits and validates input (acceptance F)", async () => {
    const tooLong = await tool(AGENT_TOKEN, "get_air_quality_history", {
      monitor_id: "living-room", metric: "co2", resolution: "raw", from: "2026-01-01T00:00:00Z", to: "2026-03-01T00:00:00Z",
    });
    expect(tooLong.isError).toBe(true);
    expect(tooLong.text).toContain("too long");
    const badTime = await tool(AGENT_TOKEN, "get_air_quality_summary", { monitor_id: "living-room", from: "yesterday" });
    expect(badTime.isError).toBe(true);
    const reversed = await tool(AGENT_TOKEN, "get_air_quality_events", { monitor_id: "living-room", from: isoUtc(Date.now() - 1000), to: isoUtc(Date.now() - 100_000) });
    expect(reversed.isError).toBe(true);
    const { body } = await mcp(AGENT_TOKEN, "tools/call", { name: "get_air_quality_history", arguments: { monitor_id: "living-room", metric: "radon" } });
    expect(body.error ?? body.result?.isError).toBeTruthy();
  });

  it("summary reports coverage and minutes above thresholds", async () => {
    await fill(60, (i) => ({ co2_ppm: i < 20 ? 1200 : 700 }));
    const { data } = await tool(AGENT_TOKEN, "get_air_quality_summary", { monitor_id: "living-room", from: isoUtc(Date.now() - 3600_000 - 60_000) });
    expect(data.total_samples).toBe(60);
    expect(data.metrics.co2.max).toBe(1200);
    expect(data.metrics.co2.minutes_above.elevated_above_1000).toBe(20);
    expect(data.metrics.co2.minutes_above.high_above_1500).toBe(0);
  });

  it("events finds threshold episodes and data gaps", async () => {
    // 60 minutes of data; CO2 above 1000 for minutes 40..31 ago; nothing between 20 and 11 minutes ago.
    await fill(60, (i) => ({ co2_ppm: i <= 40 && i >= 31 ? 1300 : 650 }));
    await env.DB.prepare("DELETE FROM readings WHERE measured_at_utc > ? AND measured_at_utc < ?")
      .bind(reading(21).measured_at_utc, reading(10).measured_at_utc)
      .run();
    const { data } = await tool(AGENT_TOKEN, "get_air_quality_events", { monitor_id: "living-room" });
    const co2 = data.events.filter((e: any) => e.type === "threshold");
    expect(co2).toHaveLength(1);
    expect(co2[0]).toMatchObject({ metric: "co2", level: "elevated", duration_minutes: 10, peak: 1300 });
    const gaps = data.events.filter((e: any) => e.type === "data_gap");
    expect(gaps).toHaveLength(1);
    expect(gaps[0].duration_minutes).toBe(10);
  });

  it("monitor status shows device and collector state", async () => {
    await ingest({
      monitor_id: "living-room",
      device: { model: "I-9PSL", firmware: "3.3.9" },
      collector: { version: "1.0.0", backlog: 0, oldest_pending_utc: null },
      readings: [reading(0)],
    });
    const { data } = await tool(AGENT_TOKEN, "get_monitor_status", { monitor_id: "living-room" });
    expect(data).toMatchObject({ status: "fresh", readings_last_hour: 1, device: { firmware: "3.3.9" }, collector: { version: "1.0.0", backlog_readings: 0 } });
  });
});
