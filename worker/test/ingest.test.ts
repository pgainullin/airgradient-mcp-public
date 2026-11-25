import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_READINGS } from "../src/ingest";
import { ingest, reading, seed } from "./helpers";

const count = async () => (await env.DB.prepare("SELECT count(*) AS n FROM readings").first<{ n: number }>())!.n;

describe("/ingest", () => {
  beforeEach(seed);

  it("stores a signed batch and updates monitor metadata", async () => {
    const res = await ingest({
      monitor_id: "living-room",
      device: { serial_no: "a1b2c3d4e5f6", model: "I-9PSL", firmware: "3.3.9" },
      collector: { version: "1.0.0", backlog: 2, oldest_pending_utc: reading(1).measured_at_utc },
      readings: [reading(1), reading(0)],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ accepted: 2, inserted: 2, duplicates: 0, rejected: [] });
    const m = await env.DB.prepare("SELECT * FROM monitors WHERE id = 'living-room'").first<any>();
    expect(m).toMatchObject({ firmware: "3.3.9", model: "I-9PSL", serial_no: "a1b2c3d4e5f6", collector_backlog: 2 });
    expect(m.last_measured_at_utc).toBe(reading(0).measured_at_utc);
  });

  it("is idempotent: replaying a batch inserts nothing new (acceptance B)", async () => {
    const batch = { monitor_id: "living-room", readings: [reading(3), reading(2), reading(1)] };
    await ingest(batch);
    const res = await ingest({ ...batch, readings: [...batch.readings, reading(0)] });
    expect(await res.json()).toMatchObject({ accepted: 4, inserted: 1, duplicates: 3 });
    expect(await count()).toBe(4);
  });

  it("nulls out-of-range values instead of storing them", async () => {
    const res = await ingest({ monitor_id: "living-room", readings: [reading(0, { co2_ppm: 99999, humidity_pct: -5, voc_index: null })] });
    expect(await res.json()).toMatchObject({ inserted: 1, nulled_fields: 2 });
    const r = await env.DB.prepare("SELECT co2_ppm, humidity_pct, voc_index, pm25_ugm3 FROM readings").first<any>();
    expect(r).toEqual({ co2_ppm: null, humidity_pct: null, voc_index: null, pm25_ugm3: 5 });
  });

  it("rejects readings in the future or too old, keeping the rest", async () => {
    const res = await ingest({ monitor_id: "living-room", readings: [reading(-10), reading(60 * 24 * 40), reading(0)] });
    const body: any = await res.json();
    expect(body.inserted).toBe(1);
    expect(body.rejected.map((r: any) => r.reason)).toEqual(["in_future", "too_old"]);
  });

  it("rejects a bad signature, an unknown key and a disabled key", async () => {
    const batch = { monitor_id: "living-room", readings: [reading(0)] };
    expect((await ingest(batch, { secret: "x".repeat(64) })).status).toBe(401);
    expect((await ingest(batch, { keyId: "nope" })).status).toBe(401);
    expect((await ingest(batch, { keyId: "off-key" })).status).toBe(401);
    expect(await count()).toBe(0);
  });

  it("rejects a timestamp outside the replay window", async () => {
    const res = await ingest({ monitor_id: "living-room", readings: [reading(0)] }, { ts: Math.floor(Date.now() / 1000) - 600 });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: "timestamp_out_of_window" });
  });

  it("binds a key to its monitor", async () => {
    const res = await ingest({ monitor_id: "bedroom", readings: [reading(0)] }, { keyId: "lr-key" });
    expect(res.status).toBe(403);
  });

  it("rejects malformed payloads", async () => {
    expect((await ingest(null, { raw: "{not json" })).status).toBe(400);
    expect((await ingest({ monitor_id: "living-room", readings: [] })).status).toBe(422);
    expect((await ingest({ monitor_id: "living-room", readings: [{ ...reading(0), co2_ppm: "high" }] })).status).toBe(422);
    const many = Array.from({ length: MAX_READINGS + 1 }, (_, i) => reading(i));
    expect((await ingest({ monitor_id: "living-room", readings: many })).status).toBe(422);
  });

  it("rejects oversized bodies", async () => {
    const res = await ingest(null, { raw: JSON.stringify({ pad: "x".repeat(600 * 1024) }) });
    expect(res.status).toBe(413);
  });

  it("refuses requests without credentials", async () => {
    const { call } = await import("./helpers");
    expect((await call("/ingest", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await call("/ingest")).status).toBe(405);
  });
});
