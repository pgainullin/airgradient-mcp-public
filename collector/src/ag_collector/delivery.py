"""Signed delivery of outbox batches to the Worker's /ingest endpoint."""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import random
import time
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from typing import Any

import httpx

from . import __version__
from .outbox import Outbox

log = logging.getLogger(__name__)

BACKOFF_BASE_S = 5.0
BACKOFF_MAX_S = 120.0  # keeps recovery after an outage inside the 2-minute freshness target


def sign(secret: str, timestamp: str, body: bytes) -> str:
    mac = hmac.new(secret.encode(), timestamp.encode() + b"." + body, hashlib.sha256)
    return f"v1={mac.hexdigest()}"


@dataclass
class Result:
    ok: bool
    sent: int = 0
    rejected: int = 0
    retry_after_s: float | None = None
    error: str | None = None


class Backoff:
    """Exponential backoff with full jitter; reset on success."""

    def __init__(self, base: float = BACKOFF_BASE_S, cap: float = BACKOFF_MAX_S, clock=time.monotonic):
        self.base, self.cap, self.clock = base, cap, clock
        self.failures = 0
        self.not_before = 0.0

    def ready(self) -> bool:
        return self.clock() >= self.not_before

    def success(self) -> None:
        self.failures = 0
        self.not_before = 0.0

    def failure(self, retry_after: float | None = None) -> float:
        self.failures += 1
        delay = random.uniform(0, min(self.cap, self.base * 2 ** (self.failures - 1)))
        if retry_after is not None:
            delay = max(delay, min(retry_after, self.cap))
        self.not_before = self.clock() + delay
        return delay


def _retry_after(res: httpx.Response) -> float | None:
    value = res.headers.get("Retry-After")
    if not value:
        return None
    try:
        return float(value)
    except ValueError:
        try:
            return max(0.0, parsedate_to_datetime(value).timestamp() - time.time())
        except (TypeError, ValueError):
            return None


class Deliverer:
    def __init__(self, client: httpx.Client, outbox: Outbox, *, monitor_id: str, ingest_url: str, key_id: str, secret: str, batch_size: int):
        self.client, self.outbox = client, outbox
        self.monitor_id, self.ingest_url, self.key_id, self.secret = monitor_id, ingest_url, key_id, secret
        self.batch_size = batch_size

    def _post(self, readings: list[dict[str, Any]]) -> httpx.Response:
        # Batches are oldest-first, so the backlog after this one is everything newer than its last reading.
        # Reporting this batch as backlog would make a successful replay look like a stuck queue.
        backlog, oldest = self.outbox.remaining_after(self.monitor_id, readings[-1]["measured_at_utc"])
        payload = {
            "monitor_id": self.monitor_id,
            "device": self.outbox.device(self.monitor_id) or {},
            "collector": {"version": __version__, "backlog": backlog, "oldest_pending_utc": oldest},
            "readings": readings,
        }
        body = json.dumps(payload, separators=(",", ":")).encode()
        ts = str(int(time.time()))
        return self.client.post(
            self.ingest_url,
            content=body,
            headers={
                "Content-Type": "application/json",
                "X-AG-Key-Id": self.key_id,
                "X-AG-Timestamp": ts,
                "X-AG-Signature": sign(self.secret, ts, body),
                "User-Agent": f"ag-collector/{__version__}",
            },
            timeout=30,
        )

    def deliver_once(self, size: int | None = None) -> Result:
        """Sends the oldest pending batch. Non-retryable 4xx answers bisect the batch to isolate bad records."""
        size = size or self.batch_size
        batch = self.outbox.pending(self.monitor_id, size)
        if not batch:
            return Result(ok=True)
        keys = [r["measured_at_utc"] for r in batch]
        try:
            res = self._post(batch)
        except httpx.HTTPError as e:
            self.outbox.note_failure(self.monitor_id, keys, f"network: {e}")
            return Result(ok=False, error=f"network error: {e}")

        if res.status_code == 200:
            body = res.json()
            rejected = {r["measured_at_utc"]: r["reason"] for r in body.get("rejected", [])}
            sent = [k for k in keys if k not in rejected]
            self.outbox.mark(self.monitor_id, sent, rejected)
            if rejected:
                log.warning("server rejected %d readings: %s", len(rejected), rejected)
            return Result(ok=True, sent=len(sent), rejected=len(rejected))

        if res.status_code in (400, 413, 422):
            if len(batch) > 1:
                return self.deliver_once(size=max(1, len(batch) // 2))
            reason = f"http {res.status_code}: {res.text[:200]}"
            self.outbox.mark(self.monitor_id, [], {keys[0]: reason})
            log.error("reading %s permanently rejected: %s", keys[0], reason)
            return Result(ok=True, rejected=1)

        error = f"http {res.status_code}: {res.text[:200]}"
        if res.status_code == 401 and "timestamp_out_of_window" in res.text:
            error += " (check this machine's clock / NTP)"
        self.outbox.note_failure(self.monitor_id, keys, error)
        return Result(ok=False, error=error, retry_after_s=_retry_after(res))
