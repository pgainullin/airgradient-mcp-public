"""ag-collector: poll the AirGradient once a minute, buffer locally, deliver to the Worker."""

from __future__ import annotations

import argparse
import json
import logging
import signal
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx

from . import __version__
from .config import DEFAULT_CONFIG, Config, ConfigError, load_config, load_secret
from .delivery import Backoff, Deliverer
from .outbox import Outbox
from .sensor import FIELD_MAP, SensorError, fetch_current, normalise, sample_time

log = logging.getLogger("ag_collector")

PRUNE_EVERY_S = 3600
POLL_OFFSET_S = 2  # poll a moment after the minute boundary


class Collector:
    def __init__(self, cfg: Config, secret: str, *, sensor_client: httpx.Client, ingest_client: httpx.Client, clock=time.time):
        self.cfg = cfg
        self.clock = clock
        self.outbox = Outbox(cfg.db_path)
        self.sensor_client = sensor_client
        self.deliverer = Deliverer(
            ingest_client, self.outbox, monitor_id=cfg.monitor_id, ingest_url=cfg.ingest_url,
            key_id=cfg.key_id, secret=secret, batch_size=cfg.batch_size,
        )
        self.backoff = Backoff()
        self.stop = threading.Event()
        self.last_prune = 0.0
        self.status: dict[str, object] = {"version": __version__}

    def next_poll_after(self, t: float) -> float:
        interval = self.cfg.poll_interval_s
        return (t // interval + 1) * interval + POLL_OFFSET_S

    def poll(self) -> bool:
        measured_at = sample_time(datetime.fromtimestamp(self.clock(), timezone.utc))
        try:
            raw = fetch_current(self.sensor_client, self.cfg.sensor_url)
        except SensorError as e:
            log.warning("%s", e)
            self.status.update(last_poll_error=str(e), last_poll_error_at=measured_at)
            return False
        m = normalise(raw, measured_at)
        if m.out_of_range:
            log.warning("out-of-range values stored as null: %s", ", ".join(m.out_of_range))
        self.outbox.set_device(self.cfg.monitor_id, m.device)
        stored = self.outbox.add(self.cfg.monitor_id, m.to_payload())
        self.status.update(last_poll_at=measured_at, last_poll_error=None)
        log.debug("polled %s (%s)", measured_at, "stored" if stored else "duplicate")
        return True

    def drain(self, deadline: float) -> None:
        """Delivers pending batches until the outbox is empty, a failure, or the deadline."""
        while not self.stop.is_set() and self.clock() < deadline and self.backoff.ready():
            result = self.deliverer.deliver_once()
            if not result.ok:
                delay = self.backoff.failure(result.retry_after_s)
                log.warning("delivery failed (%s); retrying in %.0fs", result.error, delay)
                self.status.update(last_delivery_error=result.error)
                return
            self.backoff.success()
            if result.sent or result.rejected:
                self.status.update(last_delivery_at=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), last_delivery_error=None)
                # Routine one-reading deliveries stay at DEBUG; replays and rejections are worth a line.
                level = logging.INFO if result.sent > 1 or result.rejected else logging.DEBUG
                log.log(level, "delivered %d readings (%d rejected)", result.sent, result.rejected)
            else:
                return  # nothing pending

    def maybe_prune(self) -> None:
        if self.clock() - self.last_prune < PRUNE_EVERY_S:
            return
        self.last_prune = self.clock()
        r = self.outbox.prune(self.cfg.pending_retention_days, self.cfg.sent_retention_days)
        if r["dropped_pending"]:
            log.error("dropped %d undelivered readings older than %d days", r["dropped_pending"], self.cfg.pending_retention_days)

    def write_status(self) -> None:
        path = self.cfg.db_path.with_name("status.json")
        data = {**self.status, **self.outbox.stats(self.cfg.monitor_id), "written_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=2))
        tmp.replace(path)

    def run(self) -> None:
        log.info("ag-collector %s: monitor %s, sensor %s -> %s", __version__, self.cfg.monitor_id, self.cfg.sensor_url, self.cfg.ingest_url)
        next_poll = self.clock()
        while not self.stop.is_set():
            now = self.clock()
            if now >= next_poll:
                self.poll()
                next_poll = self.next_poll_after(self.clock())
            self.drain(deadline=next_poll - 1)
            self.maybe_prune()
            try:
                self.write_status()
            except OSError as e:
                log.warning("could not write status file: %s", e)
            sleep_s = next_poll - self.clock()
            if self.backoff.failures:
                sleep_s = min(sleep_s, self.backoff.not_before - self.backoff.clock())
            self.stop.wait(max(0.5, min(60.0, sleep_s)))
        self.outbox.close()
        log.info("stopped")


def cmd_probe(cfg: Config) -> int:
    """Reads the sensor once and shows how its fields map; nothing is stored or sent."""
    with httpx.Client() as client:
        raw = fetch_current(client, cfg.sensor_url)
    m = normalise(raw, sample_time())
    print(json.dumps({"device_json": raw, "mapped": m.values, "device": m.device, "out_of_range": m.out_of_range}, indent=2))
    unknown = sorted(set(raw) - {name for names in FIELD_MAP.values() for name in names})
    print(f"\nfields not mapped (kept in raw): {', '.join(unknown) or '(none)'}", file=sys.stderr)
    return 0


def cmd_status(cfg: Config) -> int:
    path = cfg.db_path.with_name("status.json")
    if path.exists():
        print(path.read_text())
    else:
        outbox = Outbox(cfg.db_path)
        print(json.dumps(outbox.stats(cfg.monitor_id), indent=2))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="ag-collector", description=__doc__)
    parser.add_argument("command", choices=["run", "probe", "status"], nargs="?", default="run")
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    logging.Formatter.converter = time.gmtime
    logging.getLogger("httpx").setLevel(logging.WARNING)  # one line per request is too noisy for launchd logs

    try:
        cfg = load_config(args.config)
        if args.command == "probe":
            return cmd_probe(cfg)
        if args.command == "status":
            return cmd_status(cfg)
        secret = load_secret(cfg)
    except ConfigError as e:
        log.error("%s", e)
        return 2
    except SensorError as e:
        log.error("%s", e)
        return 1

    with httpx.Client() as sensor_client, httpx.Client(http2=False) as ingest_client:
        collector = Collector(cfg, secret, sensor_client=sensor_client, ingest_client=ingest_client)
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, lambda *_: collector.stop.set())
        collector.run()
    return 0


if __name__ == "__main__":
    sys.exit(main())
