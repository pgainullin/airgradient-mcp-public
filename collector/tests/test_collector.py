import os
from datetime import datetime, timezone

import httpx
import pytest

from ag_collector.config import ConfigError, load_config, load_secret
from ag_collector.main import Collector

from .conftest import SECRET
from .test_sensor import DOC_EXAMPLE


def test_poll_stores_before_delivery_and_survives_sensor_errors(cfg, worker):
    sensor_ok = [True]

    def sensor(request):
        if not sensor_ok[0]:
            raise httpx.ConnectTimeout("sensor offline")
        assert request.url.path == "/measures/current"
        return httpx.Response(200, json=DOC_EXAMPLE)

    t = [datetime(2026, 10, 14, 7, 0, 30, tzinfo=timezone.utc).timestamp()]
    c = Collector(
        cfg, SECRET,
        sensor_client=httpx.Client(transport=httpx.MockTransport(sensor)),
        ingest_client=httpx.Client(transport=httpx.MockTransport(worker)),
        clock=lambda: t[0],
    )
    assert c.poll() is True
    assert c.outbox.stats("living-room")["pending"] == 1      # stored locally first
    assert c.poll() is True                                   # same minute -> same key
    assert c.outbox.stats("living-room")["pending"] == 1
    sensor_ok[0] = False
    t[0] += 60
    assert c.poll() is False
    c.drain(deadline=float("inf"))
    assert list(worker.stored) == ["2026-10-14T07:00:00Z"]
    assert worker.last_payload["device"]["firmware"] == "3.1.3"
    assert c.next_poll_after(t[0]) == datetime(2026, 10, 14, 7, 2, 2, tzinfo=timezone.utc).timestamp()


def test_secret_file_must_be_private(cfg, tmp_path, monkeypatch):
    monkeypatch.delenv("AG_INGEST_SECRET", raising=False)
    path = tmp_path / "secret"
    path.write_text("x" * 64)
    cfg = cfg.__class__(**{**cfg.__dict__, "secret_file": path})
    os.chmod(path, 0o644)
    with pytest.raises(ConfigError, match="chmod 600"):
        load_secret(cfg)
    os.chmod(path, 0o600)
    assert load_secret(cfg) == "x" * 64


def test_config_validation(tmp_path):
    p = tmp_path / "c.toml"
    p.write_text('monitor_id = "Living Room"\nsensor_url = "http://x"\ningest_url = "https://y/ingest"\nkey_id = "k"\n')
    with pytest.raises(ConfigError, match="monitor_id"):
        load_config(p)
    p.write_text('monitor_id = "lr"\nsensor_url = "http://x"\ningest_url = "http://y/ingest"\nkey_id = "k"\n')
    with pytest.raises(ConfigError, match="https"):
        load_config(p)
    p.write_text('monitor_id = "lr"\nsensor_url = "http://x/"\ningest_url = "https://y/ingest"\nkey_id = "k"\npending_retention_days = 3\n')
    with pytest.raises(ConfigError, match="at least 7"):
        load_config(p)
