-- Email invitations: let an admin pre-authorise a person before their first sign-in.
-- On first sign-in with a verified matching email, the invitation is bound to the IdP subject
-- (a principals row plus grants); from then on access is by subject only. One use each.
CREATE TABLE invitations (
  email                TEXT PRIMARY KEY,               -- stored lowercased
  monitors             TEXT NOT NULL,                  -- JSON array of monitor ids to grant
  invited_at_utc       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  expires_at_utc       TEXT NOT NULL,
  accepted_at_utc      TEXT,
  accepted_subject_id  TEXT
);

-- Administrators may manage access through the MCP admin tools. Humans only (enforced in code).
ALTER TABLE principals ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
