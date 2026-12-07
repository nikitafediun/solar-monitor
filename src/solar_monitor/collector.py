"""Collector: polls Deye Cloud and stores readings in SQLite.

Usage (from the project folder, with .venv active):

    python -m solar_monitor.collector --once     # one cycle, then exit
    python -m solar_monitor.collector            # loop, POLL_INTERVAL_MINUTES apart
    python -m solar_monitor.collector --stats    # API call counts and latest reading, no API calls

Per cycle it makes 2 API calls (station/latest + device/latest for the
inverter). The station and device lists are cached and refreshed every
INVENTORY_REFRESH_HOURS. A new access token is requested on start and then
only near its expiry.
"""
from __future__ import annotations

import argparse
import logging
import os
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from dotenv import find_dotenv, load_dotenv

from .deye_client import DeyeApiError, DeyeClient
from .storage import Storage, utc_day

log = logging.getLogger("solar_monitor.collector")

MIN_POLL_MINUTES = 2.0
DEVICE_TYPES_TO_READ = ("INVERTER",)  # the inverter reports PV, load, grid and battery points
REQUIRED_ENV = ("DEYE_BASE_URL", "DEYE_APP_ID", "DEYE_APP_SECRET", "DEYE_EMAIL", "DEYE_PASSWORD")


class ConfigError(Exception):
    pass


@dataclass(frozen=True)
class Config:
    base_url: str
    app_id: str = field(repr=False)
    app_secret: str = field(repr=False)
    email: str = field(repr=False)
    password: str = field(repr=False)
    poll_interval_minutes: float = 5.0
    db_path: Path = Path("data/solar.db")
    inventory_refresh_hours: float = 6.0

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> "Config":
        missing = [name for name in REQUIRED_ENV if not env.get(name, "").strip()]
        if missing:
            raise ConfigError(f"missing in .env: {', '.join(missing)}")
        interval = _number(env, "POLL_INTERVAL_MINUTES", 5.0)
        if interval < MIN_POLL_MINUTES:
            raise ConfigError(f"POLL_INTERVAL_MINUTES must be at least {MIN_POLL_MINUTES:g} (API quota)")
        refresh = _number(env, "INVENTORY_REFRESH_HOURS", 6.0)
        if refresh <= 0:
            raise ConfigError("INVENTORY_REFRESH_HOURS must be positive")
        return cls(
            base_url=env["DEYE_BASE_URL"].strip(),
            app_id=env["DEYE_APP_ID"].strip(),
            app_secret=env["DEYE_APP_SECRET"].strip(),
            email=env["DEYE_EMAIL"].strip(),
            password=env["DEYE_PASSWORD"],
            poll_interval_minutes=interval,
            db_path=Path(env.get("SOLAR_DB_PATH", "").strip() or "data/solar.db"),
            inventory_refresh_hours=refresh,
        )


def _number(env: Mapping[str, str], name: str, default: float) -> float:
    raw = env.get(name, "").strip()
    if not raw:
        return default
    try:
        return float(raw)
    except ValueError:
        raise ConfigError(f"{name} must be a number") from None


@dataclass
class CycleResult:
    new_station_readings: int = 0
    new_device_readings: int = 0
    stations: list[dict[str, Any]] = field(default_factory=list)  # latest station/latest body per station
    api_calls: int = 0


class Collector:
    def __init__(
        self,
        client: DeyeClient,
        storage: Storage,
        *,
        inventory_refresh_hours: float = 6.0,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.client = client
        self.storage = storage
        self.inventory_refresh_seconds = inventory_refresh_hours * 3600
        self._clock = clock
        self.station_ids: list[int] = []
        self.device_serials: list[str] = []
        self._inventory_at: float | None = None

    def refresh_inventory(self, force: bool = False) -> None:
        """Fetch the station and device lists, at most once per refresh period."""
        now = self._clock()
        if not force and self._inventory_at is not None and now - self._inventory_at < self.inventory_refresh_seconds:
            return
        stations = self.client.list_stations()
        station_ids = [s["id"] for s in stations if s.get("id") is not None]
        devices = self.client.list_devices(station_ids) if station_ids else []
        self.station_ids = station_ids
        self.device_serials = [
            str(d["deviceSn"]) for d in devices if d.get("deviceType") in DEVICE_TYPES_TO_READ and d.get("deviceSn")
        ]
        self._inventory_at = now
        log.info("inventory: %d station(s), %d device(s) to read", len(station_ids), len(self.device_serials))

    def collect_once(self) -> CycleResult:
        calls_before = sum(self.client.calls.values())
        self.refresh_inventory()
        result = CycleResult()
        now = self._clock()
        for station_id in self.station_ids:
            data = self.client.station_latest(station_id)
            result.stations.append(data)
            if self.storage.save_station_reading(station_id, data, now):
                result.new_station_readings += 1
        if self.device_serials:
            for item in self.client.device_latest(self.device_serials):
                if self.storage.save_device_reading(item, now):
                    result.new_device_readings += 1
        result.api_calls = sum(self.client.calls.values()) - calls_before
        return result


def build(config: Config, *, session: Any = None, clock: Callable[[], float] = time.time,
          sleep: Callable[[float], None] = time.sleep, check_same_thread: bool = True) -> tuple[Collector, Storage]:
    storage = Storage(config.db_path, check_same_thread=check_same_thread)
    client = DeyeClient(
        config.base_url, config.app_id, config.app_secret, config.email, config.password,
        session=session, clock=clock, sleep=sleep,
        on_call=lambda path: storage.record_api_call(path, clock()),
    )
    collector = Collector(client, storage, inventory_refresh_hours=config.inventory_refresh_hours, clock=clock)
    return collector, storage


def _fmt_time(ts: Any) -> str:
    try:
        return datetime.fromtimestamp(float(ts)).strftime("%Y-%m-%d %H:%M")
    except (TypeError, ValueError, OSError):
        return "unknown"


def _fmt_w(value: Any) -> str:
    return "n/a" if value is None else f"{float(value):.0f} W"


def format_cycle(result: CycleResult) -> str:
    lines = []
    for s in result.stations:
        soc = s.get("batterySOC")
        lines.append(
            f"station: battery {'n/a' if soc is None else f'{float(soc):.0f}%'}"
            f", PV {_fmt_w(s.get('generationPower'))}"
            f", load {_fmt_w(s.get('consumptionPower'))}"
            f", battery power {_fmt_w(s.get('batteryPower'))}"
            f", grid {_fmt_w(s.get('gridPower'))}"
            f" (updated {_fmt_time(s.get('lastUpdateTime'))})"
        )
    lines.append(
        f"saved: {result.new_station_readings} new station reading(s), "
        f"{result.new_device_readings} new device reading(s); API calls this cycle: {result.api_calls}"
    )
    return "\n".join(lines)


def format_stats(storage: Storage, now: float) -> str:
    today = utc_day(now)
    month_start = today[:8] + "01"
    day_calls = storage.api_calls_since(today)
    month_calls = storage.api_calls_since(month_start)
    lines = [f"API calls today (UTC {today}): {sum(day_calls.values())}",
             f"API calls this month (since {month_start}): {sum(month_calls.values())}"]
    lines += [f"  {endpoint}: {n}" for endpoint, n in month_calls.items()]
    row = storage.latest_station_reading()
    if row is None:
        lines.append("no readings stored yet")
    else:
        lines.append(
            f"latest reading: battery {row['battery_soc']}%, PV {_fmt_w(row['generation_power'])}, "
            f"load {_fmt_w(row['consumption_power'])} (updated {_fmt_time(row['last_update_time'])})"
        )
    lines.append(f"stored: {storage.count('station_readings')} station reading(s), "
                 f"{storage.count('device_readings')} device reading(s)")
    return "\n".join(lines)


def quiet_http_loggers() -> None:
    """HTTP libraries log request URLs at INFO; the Telegram URL contains the bot token."""
    for name in ("urllib3", "httpx", "httpcore"):
        logging.getLogger(name).setLevel(logging.WARNING)


def run_loop(collector: Collector, interval_seconds: float, *, clock: Callable[[], float] = time.time,
             sleep: Callable[[float], None] = time.sleep, max_cycles: int | None = None) -> None:
    cycles = 0
    while max_cycles is None or cycles < max_cycles:
        started = clock()
        try:
            print(format_cycle(collector.collect_once()), flush=True)
        except DeyeApiError as exc:
            log.error("cycle failed: %s", exc)
        cycles += 1
        if max_cycles is not None and cycles >= max_cycles:
            break
        sleep(max(0.0, interval_seconds - (clock() - started)))


def main(argv: Sequence[str] | None = None, *, env: Mapping[str, str] | None = None, session: Any = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m solar_monitor.collector", description=__doc__.split("\n")[0])
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--once", action="store_true", help="run one collection cycle and exit")
    mode.add_argument("--stats", action="store_true", help="show API call counts and the latest reading")
    parser.add_argument("-v", "--verbose", action="store_true", help="more log output")
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    quiet_http_loggers()

    if env is None:
        load_dotenv(find_dotenv(usecwd=True))
        env = os.environ
    try:
        config = Config.from_env(env)
    except ConfigError as exc:
        print(f"config error: {exc}", file=sys.stderr)
        return 2

    collector, storage = build(config, session=session)
    with storage:
        if args.stats:
            print(format_stats(storage, time.time()))
            return 0
        if args.once:
            try:
                print(format_cycle(collector.collect_once()))
            except DeyeApiError as exc:
                print(f"collection failed: {exc}", file=sys.stderr)
                return 1
            return 0
        log.info("collector started, every %g min, database %s (Ctrl+C to stop)",
                 config.poll_interval_minutes, config.db_path)
        try:
            run_loop(collector, config.poll_interval_minutes * 60)
        except KeyboardInterrupt:
            log.info("stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
