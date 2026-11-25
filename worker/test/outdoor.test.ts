import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pm25OneHourBand, psiBand } from "../src/outdoor/nea";
import { AGENT_TOKEN, appEnv, mcp, seed, tool } from "./helpers";

const realFetch = globalThis.fetch;

/** NEA responses as returned on 19 Oct 2026 10:00 SGT (trimmed to the fields we read). */
function neaResponses(timestamp: string, overrides: { psi?: unknown; pm25?: unknown } = {}) {
  const psi = overrides.psi ?? {
    code: 0,
    data: {
      items: [{
        date: "2026-10-19", timestamp, updatedTimestamp: timestamp,
        readings: {
          psi_twenty_four_hourly: { north: 86, south: 94, west: 129, east: 99, central: 108 },
          pm25_twenty_four_hourly: { north: 43, south: 50, west: 82, east: 55, central: 62 },
          pm10_twenty_four_hourly: { north: 57, south: 64, west: 102, east: 84, central: 81 },
          no2_one_hour_max: { north: 26, south: 19, west: 32, east: 21, central: 22 },
          so2_twenty_four_hourly: { north: 10, south: 3, west: 7, east: 5, central: 6 },
          o3_eight_hour_max: { north: 6, south: 10, west: 16, east: 7, central: 11 },
          co_eight_hour_max: { north: 1, south: 1, west: 1, east: 1, central: 1 },
        },
      }],
    },
  };
  const pm25 = overrides.pm25 ?? {
    code: 0,
    data: { items: [{ date: "2026-10-19", timestamp, updatedTimestamp: timestamp, readings: { pm25_one_hourly: { north: 50, south: 38, west: 74, east: 45, central: 58 } } }] },
  };
  return { psi, pm25 };
}

let calls: string[] = [];
function stubNea(responses: { psi: unknown; pm25: unknown } | "down") {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://api-open.data.gov.sg/")) return realFetch(input as RequestInfo, init);
    calls.push(url);
    if (responses === "down") throw new TypeError("network connection lost");
    return Response.json(url.endsWith("/psi") ? responses.psi : responses.pm25);
  });
}

describe("get_outdoor_air_quality (NEA)", () => {
  beforeEach(async () => {
    calls = [];
    await seed();
  });
  afterEach(() => vi.restoreAllMocks());

  it("is not offered unless OUTDOOR_SG_NEA is \"true\"", async () => {
    const saved = appEnv.OUTDOOR_SG_NEA;
    try {
      for (const value of [undefined, "false"]) {
        appEnv.OUTDOOR_SG_NEA = value;
        const { body } = await mcp(AGENT_TOKEN, "tools/list");
        expect(body.result.tools.map((t: any) => t.name)).not.toContain("get_outdoor_air_quality");
        const call = await mcp(AGENT_TOKEN, "tools/call", { name: "get_outdoor_air_quality", arguments: {} });
        expect(call.body.error ?? call.body.result?.isError).toBeTruthy();
      }
    } finally {
      appEnv.OUTDOOR_SG_NEA = saved;
    }
  });

  it("maps NEA readings per region with descriptors, units and freshness", async () => {
    const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    stubNea(neaResponses(tenMinAgo));
    const { isError, data } = await tool(AGENT_TOKEN, "get_outdoor_air_quality", { region: "west" });
    expect(isError).toBe(false);
    expect(data.regions).toHaveLength(1);
    expect(data.regions[0]).toMatchObject({
      region: "west",
      psi_24h: { value: 129, descriptor: "Unhealthy" },
      pm25_1h: { value: 74, unit: "µg/m³", band: "Band II (Elevated)" },
      pm10_24h: { value: 102 },
      co_8h_max: { value: 1, unit: "mg/m³" },
    });
    expect(data.stale).toBe(false);
    expect(data.age_minutes).toBe(10);
    expect(data.source).toContain("NEA");
    expect(data.health_guidance).toContain("haze.gov.sg");
    expect(JSON.stringify(data)).not.toContain("no health advisory");
    expect(calls.sort()).toEqual(["https://api-open.data.gov.sg/v2/real-time/api/pm25", "https://api-open.data.gov.sg/v2/real-time/api/psi"]);
  });

  it("returns all five regions when none is given", async () => {
    stubNea(neaResponses(new Date().toISOString()));
    const { data } = await tool(AGENT_TOKEN, "get_outdoor_air_quality");
    expect(data.regions.map((r: any) => r.region)).toEqual(["north", "south", "east", "west", "central"]);
  });

  it("flags NEA data that missed its hourly schedule as stale", async () => {
    stubNea(neaResponses(new Date(Date.now() - 3 * 3600_000).toISOString()));
    const { data } = await tool(AGENT_TOKEN, "get_outdoor_air_quality", { region: "central" });
    expect(data.stale).toBe(true);
    expect(data.age_minutes).toBe(180);
  });

  it("reports an error, never old numbers, when NEA is unreachable or malformed", async () => {
    stubNea("down");
    const down = await tool(AGENT_TOKEN, "get_outdoor_air_quality");
    expect(down.isError).toBe(true);
    expect(down.text).toContain("unavailable");
    const logged = await env.DB.prepare("SELECT outcome, detail FROM audit_events WHERE action = 'tool:get_outdoor_air_quality' ORDER BY id DESC LIMIT 1").first<any>();
    expect(logged.outcome).toBe("error");
    expect(JSON.parse(logged.detail).reason).toBe("nea_unavailable");
    vi.restoreAllMocks();
    stubNea(neaResponses(new Date().toISOString(), { psi: { code: 1, errorMsg: "rate limited", data: {} } }));
    const bad = await tool(AGENT_TOKEN, "get_outdoor_air_quality");
    expect(bad.isError).toBe(true);
  });

  it("missing regional values are null, not guessed", async () => {
    const r = neaResponses(new Date().toISOString());
    (r.pm25 as any).data.items[0].readings.pm25_one_hourly = { north: 50 };
    stubNea(r);
    const { data } = await tool(AGENT_TOKEN, "get_outdoor_air_quality", { region: "east" });
    expect(data.regions[0].pm25_1h).toEqual({ value: null, unit: "µg/m³", band: null });
  });

  it("uses NEA's published band edges", () => {
    expect([50, 51, 100, 101, 200, 201, 300, 301].map(psiBand)).toEqual(
      ["Good", "Moderate", "Moderate", "Unhealthy", "Unhealthy", "Very Unhealthy", "Very Unhealthy", "Hazardous"],
    );
    expect([55, 56, 150, 151, 250, 251].map(pm25OneHourBand)).toEqual(
      ["Band I (Normal)", "Band II (Elevated)", "Band II (Elevated)", "Band III (High)", "Band III (High)", "Band IV (Very High)"],
    );
  });
});
