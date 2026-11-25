import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MAX_INVITE_DAYS, createInvitation, isEmail, normaliseEmail } from "../auth/invitations";
import type { Env, Principal } from "../env";

type ToolResult = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
type Guarded = (
  tool: string,
  monitor: string | null,
  body: () => Promise<Record<string, unknown>>,
  detail?: Record<string, unknown>,
) => Promise<ToolResult>;

export class AdminError extends Error {}

/**
 * Access-management tools, registered only for administrators (humans with is_admin). Every
 * call is audited by the caller's `guarded` wrapper. An admin can only hand out monitors they
 * can read themselves, and cannot revoke their own access.
 */
export function registerAdminTools(server: McpServer, env: Env, admin: Principal, readable: Set<string>, guarded: Guarded) {
  const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.registerTool(
    "invite_user",
    {
      title: "Invite a person",
      description:
        "Admin only. Lets a person read the given monitors. Admin only. Creates an email invitation to read the given monitors: they connect their MCP client to this server and sign in with that email, and access is granted on that sign-in (no further admin step). This also re-enables or extends an existing account, again on its next sign-in with that email. Invitations expire (default 14 days).",
      inputSchema: z.object({
        email: z.string().max(254).describe("The person's email address, exactly as they will sign in with it"),
        monitor_ids: z.array(z.string().max(63)).min(1).max(20).describe("Monitors they may read, from list_monitors"),
        expires_in_days: z.number().int().min(1).max(MAX_INVITE_DAYS).default(14),
      }),
      annotations: write,
    },
    async ({ email, monitor_ids, expires_in_days }) =>
      guarded("invite_user", null, async () => {
        if (!isEmail(email)) throw new AdminError(`"${email}" is not a valid email address.`);
        const unknown = monitor_ids.filter((m) => !readable.has(m));
        if (unknown.length) throw new AdminError(`You can only grant monitors you can read. Not available: ${unknown.join(", ")}.`);
        const e = normaliseEmail(email);
        const monitors = [...new Set(monitor_ids)];

        // Never grant by a stored email: it may be stale or reassigned. Access always waits for a
        // sign-in that proves the address now, which also covers existing accounts.
        const inv = await createInvitation(env, e, monitors, expires_in_days);
        return {
          result: "invited",
          email: e,
          monitors: inv.monitors,
          expires_at_utc: inv.expires_at_utc,
          next_step: `Ask them to add this MCP server (${env.PUBLIC_ORIGIN}/mcp) in their client (or reconnect it, if they already have) and sign in with ${e}. No further step is needed from you.`,
        };
      }, { email: normaliseEmail(email), monitors: monitor_ids }),
  );

  server.registerTool(
    "list_users",
    {
      title: "List users and invitations",
      description: "Admin only. Everyone with access (people and service identities), the monitors each can read, and pending invitations.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      guarded("list_users", null, async () => {
        const { results: people } = await env.DB.prepare(
          `SELECT p.subject_id, p.kind, p.email, p.label, p.enabled, p.is_admin, p.created_at_utc,
                  (SELECT json_group_array(monitor_id) FROM grants g WHERE g.subject_id = p.subject_id) AS monitors
           FROM principals p ORDER BY p.kind, p.email, p.subject_id`,
        ).all<Record<string, unknown>>();
        const { results: invites } = await env.DB.prepare(
          "SELECT email, monitors, invited_at_utc, expires_at_utc FROM invitations WHERE accepted_at_utc IS NULL ORDER BY invited_at_utc",
        ).all<Record<string, unknown>>();
        const now = new Date().toISOString();
        return {
          users: people.map((p) => ({
            ...p,
            enabled: p.enabled === 1,
            is_admin: p.is_admin === 1,
            monitors: JSON.parse(String(p.monitors ?? "[]")),
          })),
          pending_invitations: invites.map((i) => ({
            ...i,
            monitors: JSON.parse(String(i.monitors)),
            expired: String(i.expires_at_utc) <= now,
          })),
        };
      }),
  );

  server.registerTool(
    "revoke_user",
    {
      title: "Remove a person's access",
      description:
        "Admin only. Cancels a pending invitation, or disables an account so it can no longer read anything (takes effect on its next request). Accepts an email address or a subject id from list_users. Re-enable later with invite_user.",
      inputSchema: z.object({ user: z.string().max(255).describe("Email address or subject id") }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ user }) =>
      guarded("revoke_user", null, async () => {
        const key = user.trim();
        // An exact subject id wins, so a subject that happens to look like an email still resolves.
        type Target = { subject_id: string; kind: string; email: string | null };
        const bySubject = await env.DB.prepare("SELECT subject_id, kind, email FROM principals WHERE subject_id = ?").bind(key).first<Target>();
        const email = !bySubject && isEmail(key) ? normaliseEmail(key) : null;
        const target =
          bySubject ??
          (email
            ? await env.DB.prepare("SELECT subject_id, kind, email FROM principals WHERE lower(email) = ? AND kind = 'human' ORDER BY enabled DESC")
                .bind(email)
                .first<Target>()
            : null);
        // Validate before writing anything, then cancel and disable together.
        if (target?.subject_id === admin.subject_id) throw new AdminError("You cannot revoke your own access.");
        const [cancel] = await env.DB.batch([
          // Also the target's stored address, so a pending invitation can't re-enable them on sign-in.
          env.DB.prepare("DELETE FROM invitations WHERE email IN (?1, lower(?2)) AND accepted_at_utc IS NULL").bind(email, target?.email ?? null),
          env.DB.prepare("UPDATE principals SET enabled = 0 WHERE subject_id = ?").bind(target?.subject_id ?? null),
        ]);
        const cancelled = cancel.meta.changes ?? 0;
        if (!target && !cancelled) throw new AdminError(`No user or pending invitation matches "${key}".`);
        return { cancelled_invitation: cancelled > 0, disabled_subject_id: target?.subject_id ?? null };
      }, { user }),
  );
}
