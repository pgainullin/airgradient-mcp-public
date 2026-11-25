import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import type { Env } from "../src/env";
import { isoUtc } from "../src/time";

export const ORIGIN = "http://localhost:8787";
export const appEnv = env as unknown as Env;

export async function call(input: string | Request, init?: RequestInit): Promise<Response> {
  const request = typeof input === "string" ? new Request(new URL(input, ORIGIN), init) : input;
  // Real traffic always carries Host; synthetic test requests do not.
  if (!request.headers.has("Host")) request.headers.set("Host", new URL(request.url).host);
  const ctx = createExecutionContext();
  const res = await worker.fetch(request, appEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export async function sha256Hex(value: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Service token for the "agent" principal: granted living-room only. */
export const AGENT_TOKEN = `agsvc_agentcred01_${"s".repeat(43)}`;
export const EXPIRED_TOKEN = `agsvc_expiredcred_${"e".repeat(43)}`;
export const BED_AGENT_TOKEN = `agsvc_bedcred0001_${"t".repeat(43)}`;

export async function seed() {
  const db = env.DB;
  const future = isoUtc(Date.now() + 30 * 86400_000);
  const past = isoUtc(Date.now() - 86400_000);
  await db.batch([
    db.prepare("DELETE FROM readings"),
    db.prepare("DELETE FROM readings_hourly"),
    db.prepare("DELETE FROM invitations"),
    db.prepare("DELETE FROM grants"),
    db.prepare("DELETE FROM service_credentials"),
    db.prepare("DELETE FROM ingestion_keys"),
    db.prepare("DELETE FROM principals"),
    db.prepare("DELETE FROM monitors"),
    db.prepare("DELETE FROM audit_events"),
    db.prepare("DELETE FROM job_state"),
    db.prepare("INSERT INTO monitors (id, label, location) VALUES ('living-room', 'Living room', 'Home')"),
    db.prepare("INSERT INTO monitors (id, label, location) VALUES ('bedroom', 'Bedroom', 'Home')"),
    db.prepare("INSERT INTO monitors (id, label, location, enabled) VALUES ('office', 'Office', 'Home', 0)"),
    db.prepare("INSERT INTO ingestion_keys (key_id, monitor_id) VALUES ('lr-key', 'living-room')"),
    db.prepare("INSERT INTO ingestion_keys (key_id, monitor_id) VALUES ('bed-key', 'bedroom')"),
    db.prepare("INSERT INTO ingestion_keys (key_id, monitor_id, enabled) VALUES ('off-key', 'living-room', 0)"),
    db.prepare("INSERT INTO principals (subject_id, kind, label) VALUES ('svc-agent', 'service', 'Test agent')"),
    db.prepare("INSERT INTO principals (subject_id, kind, label) VALUES ('svc-bed', 'service', 'Bedroom agent')"),
    db.prepare("INSERT INTO principals (subject_id, kind, email) VALUES ('human-sub-1', 'human', 'alice@example.com')"),
    db.prepare("INSERT INTO grants VALUES ('svc-agent', 'living-room', 'read')"),
    db.prepare("INSERT INTO grants VALUES ('svc-agent', 'office', 'read')"),
    db.prepare("INSERT INTO grants VALUES ('svc-bed', 'bedroom', 'read')"),
    db.prepare("INSERT INTO grants VALUES ('human-sub-1', 'living-room', 'read')"),
    db.prepare("INSERT INTO service_credentials (credential_id, subject_id, secret_sha256, expires_at_utc) VALUES ('agentcred01', 'svc-agent', ?, ?)").bind(await sha256Hex("s".repeat(43)), future),
    db.prepare("INSERT INTO service_credentials (credential_id, subject_id, secret_sha256, expires_at_utc) VALUES ('expiredcred', 'svc-agent', ?, ?)").bind(await sha256Hex("e".repeat(43)), past),
    db.prepare("INSERT INTO service_credentials (credential_id, subject_id, secret_sha256, expires_at_utc) VALUES ('bedcred0001', 'svc-bed', ?, ?)").bind(await sha256Hex("t".repeat(43)), future),
  ]);
}

export async function hmacHex(secret: string, message: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function ingest(body: unknown, opts: { keyId?: string; secret?: string; ts?: number; raw?: string } = {}) {
  const keyId = opts.keyId ?? "lr-key";
  const secret = opts.secret ?? (keyId === "bed-key" ? "b" : keyId === "off-key" ? "c" : "a").repeat(64);
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const text = opts.raw ?? JSON.stringify(body);
  return call("/ingest", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-AG-Key-Id": keyId,
      "X-AG-Timestamp": ts,
      "X-AG-Signature": `v1=${await hmacHex(secret, `${ts}.${text}`)}`,
    },
    body: text,
  });
}

export function reading(minutesAgo: number, overrides: Record<string, unknown> = {}) {
  const t = Math.floor(Date.now() / 60_000) * 60_000 - minutesAgo * 60_000;
  return {
    measured_at_utc: isoUtc(t),
    co2_ppm: 600,
    pm1_ugm3: 2,
    pm25_ugm3: 5,
    pm10_ugm3: 6,
    temperature_c: 21.5,
    humidity_pct: 45,
    voc_index: 100,
    nox_index: 1,
    raw: { rco2: 600, atmpCompensated: 21.5 },
    ...overrides,
  };
}

let rpcId = 1;
/** Calls an MCP tool over Streamable HTTP and returns the parsed tool result. */
export async function mcp(token: string | null, method: string, params: Record<string, unknown> = {}) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2025-06-18",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await call("/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }) });
  const text = await res.text();
  let body: any = null;
  if (text.startsWith("{")) body = JSON.parse(text);
  else {
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    body = line ? JSON.parse(line.slice(6)) : null;
  }
  return { res, body, text };
}

export async function tool(token: string, name: string, args: Record<string, unknown> = {}) {
  const { res, body, text } = await mcp(token, "tools/call", { name, arguments: args });
  if (!body?.result) throw new Error(`tools/call ${name} failed: ${res.status} ${text}`);
  const result = body.result;
  return { isError: !!result.isError, text: result.content?.[0]?.text as string, data: result.structuredContent as any };
}
