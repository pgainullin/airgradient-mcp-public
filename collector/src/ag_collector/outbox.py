"""Durable local outbox. Every reading is committed here before any delivery attempt."""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS outbox (
  monitor_id      TEXT NOT NULL,
  measured_at_utc TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'rejected')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at_utc  TEXT NOT NULL,
  sent_at_utc     TEXT,
  PRIMARY KEY (monitor_id, measured_at_utc)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS outbox_pending ON outbox (status, measured_at_utc);
CREATE TABLE IF NOT EXISTS device (
  monitor_id TEXT PRIMARY KEY,
  info_json  TEXT NOT NULL
);
"""


def utc_iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class Outbox:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path, isolation_level=None)  # autocommit; explicit transactions below
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")  # a reading acknowledged locally survives power loss
        self.db.executescript(SCHEMA)
        path.chmod(0o600)

    def close(self) -> None:
        self.db.close()

    def add(self, monitor_id: str, reading: dict[str, Any], now: datetime | None = None) -> bool:
        """Stores a reading; returns False if one with the same idempotency key already exists."""
        cur = self.db.execute(
            "INSERT OR IGNORE INTO outbox (monitor_id, measured_at_utc, payload_json, created_at_utc) VALUES (?, ?, ?, ?)",
            (monitor_id, reading["measured_at_utc"], json.dumps(reading, separators=(",", ":")), utc_iso(now or datetime.now(timezone.utc))),
        )
        return cur.rowcount == 1

    def set_device(self, monitor_id: str, info: dict[str, Any]) -> None:
        self.db.execute(
            "INSERT INTO device (monitor_id, info_json) VALUES (?, ?) ON CONFLICT (monitor_id) DO UPDATE SET info_json = excluded.info_json",
            (monitor_id, json.dumps(info)),
        )

    def device(self, monitor_id: str) -> dict[str, Any] | None:
        row = self.db.execute("SELECT info_json FROM device WHERE monitor_id = ?", (monitor_id,)).fetchone()
        return json.loads(row[0]) if row else None

    def pending(self, monitor_id: str, limit: int) -> list[dict[str, Any]]:
        rows = self.db.execute(
            "SELECT payload_json FROM outbox WHERE monitor_id = ? AND status = 'pending' ORDER BY measured_at_utc LIMIT ?",
            (monitor_id, limit),
        ).fetchall()
        return [json.loads(r[0]) for r in rows]

    def stats(self, monitor_id: str) -> dict[str, Any]:
        row = self.db.execute(
            """SELECT
                 sum(status = 'pending'), min(CASE WHEN status = 'pending' THEN measured_at_utc END),
                 sum(status = 'sent'), sum(status = 'rejected'), max(CASE WHEN status = 'sent' THEN measured_at_utc END)
               FROM outbox WHERE monitor_id = ?""",
            (monitor_id,),
        ).fetchone()
        return {
            "pending": row[0] or 0,
            "oldest_pending_utc": row[1],
            "sent_retained": row[2] or 0,
            "rejected": row[3] or 0,
            "newest_sent_utc": row[4],
        }

    def remaining_after(self, monitor_id: str, measured_at: str) -> tuple[int, str | None]:
        """Pending readings newer than `measured_at`: what is still queued once a batch ending there lands."""
        row = self.db.execute(
            "SELECT count(*), min(measured_at_utc) FROM outbox WHERE monitor_id = ? AND status = 'pending' AND measured_at_utc > ?",
            (monitor_id, measured_at),
        ).fetchone()
        return row[0], row[1]

    def mark(self, monitor_id: str, sent: list[str], rejected: dict[str, str], now: datetime | None = None) -> None:
        ts = utc_iso(now or datetime.now(timezone.utc))
        self.db.execute("BEGIN")
        try:
            self.db.executemany(
                "UPDATE outbox SET status = 'sent', sent_at_utc = ?, attempts = attempts + 1, last_error = NULL WHERE monitor_id = ? AND measured_at_utc = ?",
                [(ts, monitor_id, t) for t in sent],
            )
            self.db.executemany(
                "UPDATE outbox SET status = 'rejected', attempts = attempts + 1, last_error = ? WHERE monitor_id = ? AND measured_at_utc = ?",
                [(reason, monitor_id, t) for t, reason in rejected.items()],
            )
            self.db.execute("COMMIT")
        except BaseException:
            self.db.execute("ROLLBACK")
            raise

    def note_failure(self, monitor_id: str, measured_at: list[str], error: str) -> None:
        self.db.executemany(
            "UPDATE outbox SET attempts = attempts + 1, last_error = ? WHERE monitor_id = ? AND measured_at_utc = ?",
            [(error[:500], monitor_id, t) for t in measured_at],
        )

    def prune(self, pending_days: int, sent_days: int, now: datetime | None = None) -> dict[str, int]:
        now = now or datetime.now(timezone.utc)
        dropped = self.db.execute(
            "DELETE FROM outbox WHERE status = 'pending' AND measured_at_utc < ?", (utc_iso(now - timedelta(days=pending_days)),)
        ).rowcount
        cleaned = self.db.execute(
            "DELETE FROM outbox WHERE status IN ('sent', 'rejected') AND measured_at_utc < ?", (utc_iso(now - timedelta(days=sent_days)),)
        ).rowcount
        return {"dropped_pending": dropped, "cleaned": cleaned}
