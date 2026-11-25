from datetime import datetime, timedelta, timezone

import httpx

from ag_collector.delivery import Backoff, Deliverer
from ag_collector.outbox import Outbox

from .conftest import SECRET


def reading(minute: int, **kw):
    t = datetime(2026, 10, 14, 7, 0, tzinfo=timezone.utc) + timedelta(minutes=minute)
    return {"measured_at_utc": t.strftime("%Y-%m-%dT%H:%M:%SZ"), "co2_ppm": 600.0, **kw}


def make(cfg, worker):
    outbox = Outbox(cfg.db_path)
    client = httpx.Client(transport=httpx.MockTransport(worker))
    d = Deliverer(client, outbox, monitor_id=cfg.monitor_id, ingest_url=cfg.ingest_url, key_id=cfg.key_id, secret=SECRET, batch_size=cfg.batch_size)
    return outbox, d


def drain(d):
    while True:
        r = d.deliver_once()
        if not r.ok or (r.sent == 0 and r.rejected == 0):
            return r


def test_outbox_add_is_idempotent(cfg):
    outbox = Outbox(cfg.db_path)
    assert outbox.add("living-room", reading(0)) is True
    assert outbox.add("living-room", reading(0)) is False
    assert outbox.stats("living-room")["pending"] == 1
    assert oct(cfg.db_path.stat().st_mode & 0o777) == "0o600"


def test_outage_buffers_then_replays_everything_once(cfg, worker):
    """Acceptance B: interruption buffers data and replays without duplicates."""
    outbox, d = make(cfg, worker)
    for i in range(2):
        outbox.add("living-room", reading(i))
    assert drain(d).ok
    assert len(worker.stored) == 2

    worker.fail_with = httpx.ConnectError("network down")
    for i in range(2, 10):
        outbox.add("living-room", reading(i))
        assert d.deliver_once().ok is False
    assert outbox.stats("living-room")["pending"] == 8

    worker.fail_with = None
    # Simulate a lost response on the first replay: the server stored it, the collector did not hear back.
    first_batch = outbox.pending("living-room", cfg.batch_size)
    for r in first_batch:
        worker.stored[r["measured_at_utc"]] = r
    assert drain(d).ok
    assert outbox.stats("living-room")["pending"] == 0
    assert sorted(worker.stored) == [reading(i)["measured_at_utc"] for i in range(10)]


def test_sends_oldest_first_and_reports_backlog(cfg, worker):
    outbox, d = make(cfg, worker)
    for i in (5, 1, 3, 2, 4):
        outbox.add("living-room", reading(i))
    d.deliver_once()
    p = worker.last_payload
    assert [r["measured_at_utc"] for r in p["readings"]] == [reading(i)["measured_at_utc"] for i in (1, 2, 3)]
    # Backlog excludes the batch in flight: 2 remain, the oldest of which is minute 4.
    assert p["collector"]["backlog"] == 2
    assert p["collector"]["oldest_pending_utc"] == reading(4)["measured_at_utc"]
    d.deliver_once()
    assert worker.last_payload["collector"] == {"version": "1.0.0", "backlog": 0, "oldest_pending_utc": None}


def test_malformed_record_is_isolated_by_bisection(cfg, worker):
    outbox, d = make(cfg, worker)
    for i in range(3):
        outbox.add("living-room", reading(i))
    worker.reject_values = {reading(1)["measured_at_utc"]}
    drain(d)
    s = outbox.stats("living-room")
    assert s["pending"] == 0 and s["rejected"] == 1
    assert sorted(worker.stored) == [reading(0)["measured_at_utc"], reading(2)["measured_at_utc"]]


def test_server_errors_keep_readings_and_honour_retry_after(cfg, worker):
    outbox, d = make(cfg, worker)
    outbox.add("living-room", reading(0))
    worker.fail_with = 429
    r = d.deliver_once()
    assert r.ok is False and r.retry_after_s == 7
    assert outbox.stats("living-room")["pending"] == 1
    clock = [0.0]
    b = Backoff(clock=lambda: clock[0])
    assert b.failure(r.retry_after_s) >= 7
    assert not b.ready()
    clock[0] = 121
    assert b.ready()


def test_prune_keeps_pending_within_retention(cfg):
    outbox = Outbox(cfg.db_path)
    now = datetime(2026, 10, 14, 7, 0, tzinfo=timezone.utc)
    old = {"measured_at_utc": (now - timedelta(days=31)).strftime("%Y-%m-%dT%H:%M:%SZ")}
    week = {"measured_at_utc": (now - timedelta(days=8)).strftime("%Y-%m-%dT%H:%M:%SZ")}
    outbox.add("living-room", old)
    outbox.add("living-room", week)
    assert outbox.prune(30, 2, now=now) == {"dropped_pending": 1, "cleaned": 0}
    assert outbox.stats("living-room")["pending"] == 1
