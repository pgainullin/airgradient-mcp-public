import type { Env } from "./env";
import { isoUtc } from "./time";

export interface AuditEvent {
  subject_id?: string | null;
  action: string;
  monitor_id?: string | null;
  outcome: "allowed" | "denied" | "error" | "ok";
  /** Free-form context. Never put tokens, secrets or signatures here. */
  detail?: Record<string, unknown>;
}

export async function audit(env: Env, event: AuditEvent): Promise<void> {
  try {
    await env.DB.prepare(
      "INSERT INTO audit_events (time, subject_id, action, monitor_id, outcome, detail) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(
        isoUtc(Date.now()),
        event.subject_id ?? null,
        event.action,
        event.monitor_id ?? null,
        event.outcome,
        event.detail ? JSON.stringify(event.detail) : null,
      )
      .run();
  } catch (err) {
    // Auditing must not take the service down, but a failure must be visible in logs.
    console.error("audit write failed", event.action, err);
  }
}
