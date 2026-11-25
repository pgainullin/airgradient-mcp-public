/**
 * Outdoor air quality for Singapore from NEA's public real-time API (data.gov.sg, no key needed).
 * NEA publishes hourly, just after the hour. Responses are cached at Cloudflare's edge for
 * CACHE_TTL_S so repeated MCP calls do not hit NEA each time.
 */
export const NEA_BASE = "https://api-open.data.gov.sg/v2/real-time/api";
export const REGIONS = ["north", "south", "east", "west", "central"] as const;
export type Region = (typeof REGIONS)[number];
const CACHE_TTL_S = 300;
/** NEA updates hourly; anything older than this means NEA has not published on schedule. */
export const NEA_STALE_AFTER_MIN = 90;

/** NEA's 24-hour PSI descriptors (nea.gov.sg air pollution FAQs). */
export function psiBand(psi: number): string {
  if (psi <= 50) return "Good";
  if (psi <= 100) return "Moderate";
  if (psi <= 200) return "Unhealthy";
  if (psi <= 300) return "Very Unhealthy";
  return "Hazardous";
}

/**
 * NEA's 1-hour PM2.5 bands (nea.gov.sg). MOH/NEA publish a personal guide keyed to these bands
 * for immediate activities; the 24-hour PSI and its health advisory are for planning ahead.
 */
export function pm25OneHourBand(pm25: number): string {
  if (pm25 <= 55) return "Band I (Normal)";
  if (pm25 <= 150) return "Band II (Elevated)";
  if (pm25 <= 250) return "Band III (High)";
  return "Band IV (Very High)";
}

export class NeaUnavailable extends Error {}

interface NeaItem {
  timestamp: string;
  updatedTimestamp: string;
  readings: Record<string, Partial<Record<Region, number>>>;
}

async function fetchNea(endpoint: "psi" | "pm25"): Promise<NeaItem> {
  let res: Response;
  try {
    res = await fetch(`${NEA_BASE}/${endpoint}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
      cf: { cacheTtl: CACHE_TTL_S, cacheEverything: true },
    } as RequestInit);
  } catch (err) {
    throw new NeaUnavailable(`NEA ${endpoint} request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) throw new NeaUnavailable(`NEA ${endpoint} answered HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as { code?: number; data?: { items?: NeaItem[] } } | null;
  const item = body?.data?.items?.[0];
  if (body?.code !== 0 || !item?.readings || !item.timestamp) throw new NeaUnavailable(`NEA ${endpoint} returned no readings`);
  return item;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export async function outdoorAirQuality(regions: readonly Region[], now = Date.now()) {
  const [psi, pm25] = await Promise.all([fetchNea("psi"), fetchNea("pm25")]);
  const r = psi.readings;
  const out = regions.map((region) => {
    const psi24 = num(r.psi_twenty_four_hourly?.[region]);
    const pm1h = num(pm25.readings.pm25_one_hourly?.[region]);
    return {
      region,
      psi_24h: { value: psi24, descriptor: psi24 === null ? null : psiBand(psi24) },
      pm25_1h: { value: pm1h, unit: "µg/m³", band: pm1h === null ? null : pm25OneHourBand(pm1h) },
      pm25_24h: { value: num(r.pm25_twenty_four_hourly?.[region]), unit: "µg/m³" },
      pm10_24h: { value: num(r.pm10_twenty_four_hourly?.[region]), unit: "µg/m³" },
      no2_1h_max: { value: num(r.no2_one_hour_max?.[region]), unit: "µg/m³" },
      so2_24h: { value: num(r.so2_twenty_four_hourly?.[region]), unit: "µg/m³" },
      o3_8h_max: { value: num(r.o3_eight_hour_max?.[region]), unit: "µg/m³" },
      co_8h_max: { value: num(r.co_eight_hour_max?.[region]), unit: "mg/m³" },
    };
  });
  const asOf = [psi.timestamp, pm25.timestamp].map((t) => Date.parse(t)).filter(Number.isFinite);
  const oldest = asOf.length ? Math.min(...asOf) : null;
  const ageMin = oldest === null ? null : Math.round((now - oldest) / 60_000);
  const toUtc = (t: string) => new Date(Date.parse(t)).toISOString().replace(".000Z", "Z");
  return {
    regions: out,
    psi_as_of_utc: toUtc(psi.timestamp),
    pm25_1h_as_of_utc: toUtc(pm25.timestamp),
    age_minutes: ageMin,
    stale: ageMin === null || ageMin > NEA_STALE_AFTER_MIN,
    update_frequency: "hourly (NEA publishes just after each hour)",
    scales: {
      psi_24h: "Good 0-50, Moderate 51-100, Unhealthy 101-200, Very Unhealthy 201-300, Hazardous >300",
      pm25_1h: "Band I Normal <=55, II Elevated 56-150, III High 151-250, IV Very High >=251 µg/m³",
    },
    health_guidance:
      "For immediate outdoor activities, MOH/NEA publish a personal guide keyed to the 1-hour PM2.5 band; for planning the next day, use the 24-hour PSI forecast and its health advisory. Both are at https://www.haze.gov.sg. Advice also depends on personal health and condition.",
    source: "National Environment Agency (NEA) Singapore, via data.gov.sg real-time API",
  };
}
