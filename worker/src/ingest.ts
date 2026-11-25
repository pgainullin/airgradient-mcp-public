import { z } from "zod";
import { audit } from "./audit";
import type { Env } from "./env";
import { METRICS, METRIC_NAMES, inRange, type MetricName } from "./metrics";
import { DAY, isoUtc, parseIsoUtc } from "./time";
import { json } from "./http";

/**
 * POST /ingest — called only by the home collector.
 *
 * Authentication: HMAC-SHA256 over `${timestamp}.${body}` with the secret for the key id.
 *   X-AG-Key-Id:     ingestion key id (bound to exactly one monitor)
 *   X-AG-Timestamp:  unix seconds; must be within REPLAY_WINDOW_S of the Worker clock
 *   X-AG-Signature:  v1=<hex digest>
 * A replay inside the window is harmless: readings upsert idempotently on (monitor, measured_at).
 */
export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_READINGS = 500;
export const REPLAY_WINDOW_S = 300;
/** Readings may be at most this far in the future (clock drift) ... */
const MAX_FUTURE_MS = 120_000;
/** ... and no older than this (the collector buffers up to 30 days offline). */
const MAX_AGE_MS = 35 * DAY;

const nullableNumber = z.number().finite().nullable();
const ReadingSchema = z.object({
  measured_at_utc: z.string().max(40),
  co2_ppm: nullableNumber,
  pm1_ugm3: nullableNumber,
  pm25_ugm3: nullableNumber,
  pm10_ugm3: nullableNumber,
  temperature_c: nullableNumber,
  humidity_pct: nullableNumber,
  voc_index: nullableNumber,
  nox_index: nullableNumber,
  raw: z.record(z.string(), z.unknown()).optional(),
});

const PayloadSchema = z.object({
  monitor_id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  device: z
    .object({
      serial_no: z.string().max(64).nullable().optional(),
      model: z.string().max(64).nullable().optional(),
      firmware: z.string().max(64).nullable().optional(),
    })
    .optional(),
  collector: z
    .object({
      version: z.string().max(32).optional(),
      backlog: z.number().int().min(0).optional(),
      oldest_pending_utc: z.string().max(40).nullable().optional(),
    })
    .optional(),
  readings: z.array(ReadingSchema).min(1).max(MAX_READINGS),
});

export type IngestPayload = z.infer<typeof PayloadSchema>;

const encoder = new TextEncoder();

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Each ingestion key's HMAC secret is its own Worker secret, INGEST_KEY_<KEY_ID>. */
export const ingestSecretName = (keyId: string) => `INGEST_KEY_${keyId.toUpperCase().replace(/-/g, "_")}`;

function lookupSecret(env: Env, keyId: string): string | null {
  const secret = (env as unknown as Record<string, unknown>)[ingestSecretName(keyId)];
  return typeof secret === "string" && secret.length >= 32 ? secret : null;
}

async function verifySignature(secret: string, timestamp: string, body: Uint8Array, signature: Uint8Array) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "verify",
  ]);
  const prefix = encoder.encode(`${timestamp}.`);
  const message = new Uint8Array(prefix.length + body.length);
  message.set(prefix);
  message.set(body, prefix.length);
  return crypto.subtle.verify("HMAC", key, signature, message);
}

export async function handleIngest(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { Allow: "POST" });

  const keyId = request.headers.get("X-AG-Key-Id") ?? "";
  const timestamp = request.headers.get("X-AG-Timestamp") ?? "";
  const sigHeader = request.headers.get("X-AG-Signature") ?? "";
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(keyId) || !/^\d{1,12}$/.test(timestamp) || !sigHeader.startsWith("v1=")) {
    return json({ error: "unauthorized" }, 401);
  }

  const { success } = await env.INGEST_LIMITER.limit({ key: keyId });
  if (!success) return json({ error: "rate_limited" }, 429, { "Retry-After": "60" });

  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > MAX_BODY_BYTES) return json({ error: "payload_too_large" }, 413);
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > MAX_BODY_BYTES) return json({ error: "payload_too_large" }, 413);

  const skew = Math.abs(Date.now() / 1000 - Number(timestamp));
  const secret = lookupSecret(env, keyId);
  const signature = hexToBytes(sigHeader.slice(3));
  const key = await env.DB.prepare("SELECT monitor_id, enabled FROM ingestion_keys WHERE key_id = ?")
    .bind(keyId)
    .first<{ monitor_id: string; enabled: number }>();

  if (!secret || !signature || !key || !(await verifySignature(secret, timestamp, body, signature))) {
    await audit(env, { action: "ingest", outcome: "denied", detail: { key_id: keyId, reason: "bad_signature" } });
    return json({ error: "unauthorized" }, 401);
  }
  // Checked after the signature so an unauthenticated caller cannot probe clock or key state.
  if (skew > REPLAY_WINDOW_S) {
    return json({ error: "timestamp_out_of_window", server_time_utc: isoUtc(Date.now()) }, 401);
  }
  if (!key.enabled) {
    await audit(env, { action: "ingest", outcome: "denied", monitor_id: key.monitor_id, detail: { key_id: keyId, reason: "key_disabled" } });
    return json({ error: "unauthorized" }, 401);
  }

  let payload: IngestPayload;
  try {
    const parsed = PayloadSchema.safeParse(JSON.parse(new TextDecoder().decode(body)));
    if (!parsed.success) {
      return json({ error: "invalid_payload", issues: parsed.error.issues.slice(0, 10).map((i) => ({ path: i.path.join("."), message: i.message })) }, 422);
    }
    payload = parsed.data;
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  if (payload.monitor_id !== key.monitor_id) {
    await audit(env, { action: "ingest", outcome: "denied", monitor_id: payload.monitor_id, detail: { key_id: keyId, reason: "monitor_mismatch" } });
    return json({ error: "forbidden" }, 403);
  }
  const monitor = await env.DB.prepare("SELECT enabled, last_measured_at_utc FROM monitors WHERE id = ?")
    .bind(payload.monitor_id)
    .first<{ enabled: number; last_measured_at_utc: string | null }>();
  if (!monitor?.enabled) return json({ error: "monitor_disabled" }, 403);

  const now = Date.now();
  const receivedAt = isoUtc(now);
  const rows: Record<string, unknown>[] = [];
  const rejected: { measured_at_utc: string; reason: string }[] = [];
  let nulledFields = 0;
  let latest = monitor.last_measured_at_utc;

  for (const r of payload.readings) {
    const ms = parseIsoUtc(r.measured_at_utc);
    if (ms === null) {
      rejected.push({ measured_at_utc: r.measured_at_utc, reason: "invalid_timestamp" });
      continue;
    }
    if (ms > now + MAX_FUTURE_MS) {
      rejected.push({ measured_at_utc: r.measured_at_utc, reason: "in_future" });
      continue;
    }
    if (ms < now - MAX_AGE_MS) {
      rejected.push({ measured_at_utc: r.measured_at_utc, reason: "too_old" });
      continue;
    }
    const measuredAt = isoUtc(ms);
    const row: Record<string, unknown> = { measured_at_utc: measuredAt };
    for (const name of METRIC_NAMES as MetricName[]) {
      const column = METRICS[name].column;
      const incoming = r[column];
      const value = inRange(name, incoming);
      if (incoming !== null && value === null) nulledFields++;
      row[column] = value;
    }
    row.raw_json = r.raw ? JSON.stringify(r.raw) : null;
    rows.push(row);
    if (!latest || measuredAt > latest) latest = measuredAt;
  }

  let inserted = 0;
  if (rows.length > 0) {
    // One statement for the whole batch; ON CONFLICT makes replays and retries idempotent.
    const result = await env.DB.prepare(
      `INSERT INTO readings (monitor_id, measured_at_utc, received_at_utc,
         co2_ppm, pm1_ugm3, pm25_ugm3, pm10_ugm3, temperature_c, humidity_pct, voc_index, nox_index, raw_json)
       SELECT ?1, json_extract(value, '$.measured_at_utc'), ?2,
         json_extract(value, '$.co2_ppm'), json_extract(value, '$.pm1_ugm3'),
         json_extract(value, '$.pm25_ugm3'), json_extract(value, '$.pm10_ugm3'),
         json_extract(value, '$.temperature_c'), json_extract(value, '$.humidity_pct'),
         json_extract(value, '$.voc_index'), json_extract(value, '$.nox_index'),
         json_extract(value, '$.raw_json')
       FROM json_each(?3) WHERE true
       ON CONFLICT (monitor_id, measured_at_utc) DO NOTHING`,
    )
      .bind(payload.monitor_id, receivedAt, JSON.stringify(rows))
      .run();
    inserted = result.meta.changes ?? 0;
  }

  await env.DB.prepare(
    `UPDATE monitors SET
       serial_no = COALESCE(?2, serial_no), model = COALESCE(?3, model), firmware = COALESCE(?4, firmware),
       last_measured_at_utc = ?5, last_received_at_utc = ?6,
       collector_version = COALESCE(?7, collector_version),
       collector_backlog = ?8, collector_oldest_pending_utc = ?9, collector_reported_at_utc = ?6
     WHERE id = ?1`,
  )
    .bind(
      payload.monitor_id,
      payload.device?.serial_no ?? null,
      payload.device?.model ?? null,
      payload.device?.firmware ?? null,
      latest,
      receivedAt,
      payload.collector?.version ?? null,
      payload.collector?.backlog ?? null,
      payload.collector?.oldest_pending_utc ?? null,
    )
    .run();

  return json({
    accepted: rows.length,
    inserted,
    duplicates: rows.length - inserted,
    nulled_fields: nulledFields,
    rejected,
  });
}
