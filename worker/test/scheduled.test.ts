import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { applyRetention, checkAlerts, rollUpHours } from "../src/scheduled";
import { DAY, HOUR, MINUTE, isoUtc } from "../src/time";
import { AGENT_TOKEN, appEnv, ingest, reading, seed, tool } from "./helpers";

describe("hourly roll-up", () => {
  beforeEach(seed);

  it("aggregates new readings, including late replays into old hours", async () => {
    await ingest({ monitor_id: "living-room", readings: [reading(2, { co2_ppm: 500 }), reading(1, { co2_ppm: 700 })] });
    // Runs are minutes apart in production; here they are not, so place each run's clock explicitly.
    await rollUpHours(appEnv, Date.now() + 2000);
    expect((await env.DB.prepare("SELECT sum(sample_count) AS n FROM readings_hourly").first<any>()).n).toBe(2);
    await env.DB.prepare("UPDATE job_state SET value = ? WHERE key = 'rollup_watermark'").bind(isoUtc(Date.now() - 1000)).run();
    // A reading from 3 days ago arrives late (collector outbox replay).
    await ingest({ monitor_id: "living-room", readings: [reading(3 * 24 * 60, { co2_ppm: 900 })] });
    await rollUpHours(appEnv, Date.now() + 2000);
    const { results } = await env.DB.prepare("SELECT hour_utc, sample_count, co2_ppm_avg, co2_ppm_max FROM readings_hourly ORDER BY hour_utc").all<any>();
    expect(results[0]).toMatchObject({ sample_count: 1, co2_ppm_avg: 900 });
    expect(results.reduce((n: number, r: any) => n + r.sample_count, 0)).toBe(3);

    const daily = await tool(AGENT_TOKEN, "get_air_quality_history", { monitor_id: "living-room", metric: "co2", resolution: "1d", from: isoUtc(Date.now() - 5 * DAY) });
    expect(daily.data.points.reduce((n: number, p: any) => n + p.samples, 0)).toBe(3);
    expect(daily.data.points.at(-1).max).toBe(700);
  });
});

describe("retention", () => {
  beforeEach(seed);

  it("drops raw readings past retention but keeps their hourly roll-ups", async () => {
    // Pretend "now" is 100 days ahead, so today's readings are past the 90-day raw retention.
    await ingest({ monitor_id: "living-room", readings: [reading(1), reading(0)] });
    await applyRetention(appEnv, Date.now() + 100 * DAY);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM readings").first<any>()).n).toBe(0);
    expect((await env.DB.prepare("SELECT sum(sample_count) AS n FROM readings_hourly").first<any>()).n).toBe(2);
    await applyRetention(appEnv, Date.now() + 800 * DAY);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM readings_hourly").first<any>()).n).toBe(0);
  });
});

describe("alerts", () => {
  beforeEach(seed);

  it("fires once for stale data and backlog, repeats hourly, and resolves", async () => {
    const sent: string[] = [];
    const notify = async (_: unknown, text: string) => void sent.push(text);
    await ingest({
      monitor_id: "living-room",
      collector: { backlog: 30, oldest_pending_utc: isoUtc(Date.now() - 15 * MINUTE) },
      readings: [reading(0)],
    });
    await ingest({ monitor_id: "bedroom", readings: [reading(0)] }, { keyId: "bed-key" });
    const now = Date.now();
    await checkAlerts(appEnv, now, notify);
    expect(sent).toEqual([expect.stringMatching(/^ALERT Living room: collector backlog spans 15 min/)]);

    await checkAlerts(appEnv, now + 6 * MINUTE, notify); // both monitors now stale; backlog not repeated yet
    expect(sent.slice(1).sort()).toEqual([expect.stringMatching(/^ALERT Bedroom: latest/), expect.stringMatching(/^ALERT Living room: latest/)]);
    sent.length = 0;
    await checkAlerts(appEnv, now + 7 * MINUTE, notify);
    expect(sent).toEqual([]);
    await checkAlerts(appEnv, now + HOUR + 7 * MINUTE, notify);
    expect(sent).toHaveLength(3);

    sent.length = 0;
    await ingest({ monitor_id: "living-room", collector: { backlog: 0, oldest_pending_utc: null }, readings: [reading(0)] });
    await checkAlerts(appEnv, Date.now(), notify);
    // Bedroom's reading from the start of the test is fresh again at the real clock, so it resolves too.
    expect(sent.sort()).toEqual([
      expect.stringMatching(/^RESOLVED Bedroom: stale/),
      expect.stringMatching(/^RESOLVED Living room: backlog/),
      expect.stringMatching(/^RESOLVED Living room: stale/),
    ]);
  });
});
