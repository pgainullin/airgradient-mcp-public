/**
 * Measured quantities, their storage columns, units and plausible ranges.
 * A value outside its range is stored as null rather than clamped or guessed.
 */
export const METRICS = {
  co2: { column: "co2_ppm", unit: "ppm", min: 300, max: 10000, label: "CO2" },
  pm1: { column: "pm1_ugm3", unit: "µg/m³", min: 0, max: 1000, label: "PM1.0" },
  pm25: { column: "pm25_ugm3", unit: "µg/m³", min: 0, max: 1000, label: "PM2.5" },
  pm10: { column: "pm10_ugm3", unit: "µg/m³", min: 0, max: 1000, label: "PM10" },
  temperature: { column: "temperature_c", unit: "°C", min: -40, max: 85, label: "Temperature" },
  humidity: { column: "humidity_pct", unit: "%RH", min: 0, max: 100, label: "Relative humidity" },
  voc_index: { column: "voc_index", unit: "Sensirion VOC index (1-500, 100 = typical)", min: 1, max: 500, label: "VOC index" },
  nox_index: { column: "nox_index", unit: "Sensirion NOx index (1-500, 1 = typical)", min: 1, max: 500, label: "NOx index" },
} as const;

export type MetricName = keyof typeof METRICS;
export type MetricColumn = (typeof METRICS)[MetricName]["column"];
export const METRIC_NAMES = Object.keys(METRICS) as [MetricName, ...MetricName[]];

/**
 * Thresholds used by get_air_quality_events. These are configured guidance levels, not
 * health advice: CO2 1000 ppm is a common ventilation benchmark; PM2.5 15 µg/m³ is the
 * WHO 2021 24-hour guideline and 35 µg/m³ the US EPA 24-hour standard; the Sensirion
 * index levels mark readings well above each index's typical value.
 */
export const EVENT_THRESHOLDS: { metric: MetricName; level: "elevated" | "high"; above: number }[] = [
  { metric: "co2", level: "elevated", above: 1000 },
  { metric: "co2", level: "high", above: 1500 },
  { metric: "pm25", level: "elevated", above: 15 },
  { metric: "pm25", level: "high", above: 35 },
  { metric: "voc_index", level: "elevated", above: 250 },
  { metric: "nox_index", level: "elevated", above: 20 },
];

/** A threshold must be exceeded for at least this long to count as an event. */
export const EVENT_MIN_DURATION_MINUTES = 5;
/** A gap between consecutive readings longer than this is reported as a data gap. */
export const GAP_MINUTES = 5;
/** Current data older than this is reported as stale. */
export const STALE_AFTER_SECONDS = 180;

export const SOURCE = "AirGradient ONE local API, polled once a minute by the home collector";

export function inRange(metric: MetricName, value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const { min, max } = METRICS[metric];
  return value >= min && value <= max ? value : null;
}
