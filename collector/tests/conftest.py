import json

import httpx
import pytest

from ag_collector.config import Config


@pytest.fixture
def cfg(tmp_path):
    return Config(
        monitor_id="living-room",
        sensor_url="http://sensor.test",
        ingest_url="https://air.test/ingest",
        key_id="lr-key",
        db_path=tmp_path / "outbox.sqlite3",
        batch_size=3,
    )


class FakeWorker:
    """Minimal stand-in for /ingest: verifies signatures, de-duplicates, can be told to fail."""

    def __init__(self, secret: str):
        self.secret = secret
        self.stored: dict[str, dict] = {}
        self.fail_with: int | Exception | None = None
        self.reject_values: set[str] = set()
        self.calls = 0
        self.last_payload: dict | None = None

    def __call__(self, request: httpx.Request) -> httpx.Response:
        from ag_collector.delivery import sign

        self.calls += 1
        if isinstance(self.fail_with, Exception):
            raise self.fail_with
        if self.fail_with:
            return httpx.Response(self.fail_with, json={"error": "fail"}, headers={"Retry-After": "7"})
        ts = request.headers["X-AG-Timestamp"]
        assert request.headers["X-AG-Signature"] == sign(self.secret, ts, request.content)
        payload = json.loads(request.content)
        self.last_payload = payload
        bad = [r for r in payload["readings"] if r["measured_at_utc"] in self.reject_values]
        if bad and len(payload["readings"]) == 1:
            return httpx.Response(422, json={"error": "invalid_payload"})
        if bad:
            return httpx.Response(422, json={"error": "invalid_payload"})
        inserted = 0
        for r in payload["readings"]:
            if r["measured_at_utc"] not in self.stored:
                self.stored[r["measured_at_utc"]] = r
                inserted += 1
        n = len(payload["readings"])
        return httpx.Response(200, json={"accepted": n, "inserted": inserted, "duplicates": n - inserted, "rejected": []})


SECRET = "s" * 64


@pytest.fixture
def worker():
    return FakeWorker(SECRET)
