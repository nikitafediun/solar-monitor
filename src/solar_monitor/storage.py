"""SQLite storage for readings and API call counts.

Every reading keeps the raw JSON exactly as the API returned it. Parsed
columns use only field names seen in real responses (see
tests/fixtures/station_latest.json and device_latest.json).
"""
from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

# API field in /v1.0/station/latest -> column in station_readings (all watts, SOC in %)
STATION_FIELDS: dict[str, str] = {
    "generationPower": "generation_power",
    "consumptionPower": "consumption_power",
    "gridPower": "grid_power",
    "purchasePower": "purchase_power",
    "wirePower": "wire_power",
    "chargePower": "charge_power",
    "dischargePower": "discharge_power",
    "batteryPower": "battery_power",
    "batterySOC": "battery_soc",
    "irradiateIntensity": "irradiate_intensity",
}

SCHEMA = f"""
CREATE TABLE IF NOT EXISTS station_readings (
    id INTEGER PRIMARY KEY,
    station_id INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL,      -- unix seconds, when the collector asked
    last_update_time INTEGER,         -- lastUpdateTime from the API, unix seconds
    {", ".join(f"{col} REAL" for col in STATION_FIELDS.values())},
    raw_json TEXT NOT NULL,
    UNIQUE (station_id, last_update_time)
);

CREATE TABLE IF NOT EXISTS device_readings (
    id INTEGER PRIMARY KEY,
    device_sn TEXT NOT NULL,
    device_type TEXT,
    device_state INTEGER,             -- 1 online, 2 alert, 3 offline (per Deye docs)
    collection_time INTEGER,          -- collectionTime from the API, unix seconds
    fetched_at INTEGER NOT NULL,
    raw_json TEXT NOT NULL,
    UNIQUE (device_sn, collection_time)
);

CREATE TABLE IF NOT EXISTS device_points (
    reading_id INTEGER NOT NULL REFERENCES device_readings(id) ON DELETE CASCADE,
    key TEXT NOT NULL,                -- e.g. SOC, PVDailyPowerGenerationActive
    unit TEXT,
    value TEXT,                       -- as sent by the API (always a string)
    value_num REAL,                   -- value parsed as a number, NULL if not numeric
    PRIMARY KEY (reading_id, key)
);

CREATE TABLE IF NOT EXISTS alert_state (
    name TEXT PRIMARY KEY,            -- battery_low, grid_off, stale_data
    active INTEGER NOT NULL,          -- 1 while the condition holds
    since INTEGER,                    -- unix seconds when it became active
    last_sent INTEGER,                -- unix seconds of the last message about it
    detail TEXT
);

CREATE TABLE IF NOT EXISTS api_calls (
    day TEXT NOT NULL,                -- UTC date, YYYY-MM-DD
    endpoint TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, endpoint)
);
"""


def to_float(value: Any) -> float | None:
    """Parse a number the API may send as int, float, numeric string or null."""
    if value is None or isinstance(value, bool):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def to_int(value: Any) -> int | None:
    number = to_float(value)
    return int(number) if number is not None else None


def utc_day(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%d")


class Storage:
    def __init__(self, path: str | Path, *, check_same_thread: bool = True) -> None:
        """Open (and create) the database.

        The bot runs the collector in a worker thread and answers commands in the
        event loop thread, so it opens the connection with check_same_thread=False.
        Python's sqlite3 module is built in serialized mode, which makes that safe.
        """
        if str(path) != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(path), check_same_thread=check_same_thread)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA foreign_keys = ON")
        self.conn.executescript(SCHEMA)

    def close(self) -> None:
        self.conn.close()

    def __enter__(self) -> "Storage":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    # ----- writes ------------------------------------------------------

    def save_station_reading(self, station_id: int, data: dict[str, Any], fetched_at: float) -> bool:
        """Store one /station/latest response. Returns False if this lastUpdateTime is already stored."""
        cols = ["station_id", "fetched_at", "last_update_time", *STATION_FIELDS.values(), "raw_json"]
        values = [
            station_id,
            int(fetched_at),
            to_int(data.get("lastUpdateTime")),
            *(to_float(data.get(field)) for field in STATION_FIELDS),
            json.dumps(data, ensure_ascii=False),
        ]
        with self.conn:
            cur = self.conn.execute(
                f"INSERT OR IGNORE INTO station_readings ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})",
                values,
            )
        return cur.rowcount == 1

    def save_device_reading(self, item: dict[str, Any], fetched_at: float) -> bool:
        """Store one entry of deviceDataList. Returns False if this collectionTime is already stored."""
        with self.conn:
            cur = self.conn.execute(
                "INSERT OR IGNORE INTO device_readings "
                "(device_sn, device_type, device_state, collection_time, fetched_at, raw_json) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (
                    str(item.get("deviceSn")),
                    item.get("deviceType"),
                    to_int(item.get("deviceState")),
                    to_int(item.get("collectionTime")),
                    int(fetched_at),
                    json.dumps(item, ensure_ascii=False),
                ),
            )
            if cur.rowcount != 1:
                return False
            reading_id = cur.lastrowid
            points = [
                (reading_id, str(p["key"]), p.get("unit"), None if p.get("value") is None else str(p["value"]),
                 to_float(p.get("value")))
                for p in item.get("dataList") or []
                if isinstance(p, dict) and p.get("key") is not None
            ]
            self.conn.executemany(
                "INSERT OR REPLACE INTO device_points (reading_id, key, unit, value, value_num) VALUES (?, ?, ?, ?, ?)",
                points,
            )
        return True

    def record_api_call(self, endpoint: str, when: float) -> None:
        with self.conn:
            self.conn.execute(
                "INSERT INTO api_calls (day, endpoint, count) VALUES (?, ?, 1) "
                "ON CONFLICT (day, endpoint) DO UPDATE SET count = count + 1",
                (utc_day(when), endpoint),
            )

    # ----- reads -------------------------------------------------------

    def api_calls_since(self, day: str) -> dict[str, int]:
        """Calls per endpoint from the given UTC day (inclusive) until now."""
        rows = self.conn.execute(
            "SELECT endpoint, SUM(count) AS n FROM api_calls WHERE day >= ? GROUP BY endpoint ORDER BY endpoint",
            (day,),
        )
        return {row["endpoint"]: row["n"] for row in rows}

    def latest_station_reading(self) -> sqlite3.Row | None:
        return self.conn.execute(
            "SELECT * FROM station_readings ORDER BY last_update_time DESC, id DESC LIMIT 1"
        ).fetchone()

    def latest_device_reading(self, device_sn: str | None = None) -> sqlite3.Row | None:
        """Newest device reading (without its points), optionally of one device."""
        where, args = ("WHERE device_sn = ?", (device_sn,)) if device_sn else ("", ())
        return self.conn.execute(
            f"SELECT id, device_sn, device_type, device_state, collection_time, fetched_at FROM device_readings "
            f"{where} ORDER BY collection_time DESC, id DESC LIMIT 1",
            args,
        ).fetchone()

    def latest_device_points(self, device_sn: str | None = None) -> dict[str, sqlite3.Row]:
        """Data points of the newest device reading (optionally of one device), keyed by API key."""
        row = self.latest_device_reading(device_sn)
        if row is None:
            return {}
        points = self.conn.execute("SELECT key, unit, value, value_num FROM device_points WHERE reading_id = ?",
                                   (row["id"],))
        return {p["key"]: p for p in points}

    def station_stats_since(self, since: float) -> sqlite3.Row:
        """Min/max battery SOC and peak PV power of station readings updated at or after `since`."""
        return self.conn.execute(
            "SELECT COUNT(*) AS n, MIN(battery_soc) AS soc_min, MAX(battery_soc) AS soc_max, "
            "MAX(generation_power) AS pv_peak FROM station_readings WHERE last_update_time >= ?",
            (int(since),),
        ).fetchone()

    def energy_points_since(self, since: float) -> list[sqlite3.Row]:
        """Inverter readings measured at or after `since`, reduced to what energy.py needs.

        `since` should be a little before midnight so the reading closest to
        midnight is included.
        """
        return self.conn.execute(
            "SELECT r.collection_time AS t, "
            "MAX(CASE WHEN p.key = 'SOC' THEN p.value_num END) AS soc, "
            "MAX(CASE WHEN p.key = 'TotalGridPower' THEN p.value_num END) AS grid_w, "
            "MAX(CASE WHEN p.key = 'TotalChargeEnergy' THEN p.value_num END) AS charge_total, "
            "MAX(CASE WHEN p.key = 'TotalDischargeEnergy' THEN p.value_num END) AS discharge_total "
            "FROM device_readings r JOIN device_points p ON p.reading_id = r.id "
            "WHERE r.collection_time >= ? GROUP BY r.id ORDER BY r.collection_time, r.id",
            (int(since),),
        ).fetchall()

    # ----- alert state ---------------------------------------------------

    def get_alert_state(self, name: str) -> sqlite3.Row | None:
        return self.conn.execute("SELECT * FROM alert_state WHERE name = ?", (name,)).fetchone()

    def set_alert_state(self, name: str, *, active: bool, since: float | None, last_sent: float | None,
                        detail: str | None = None) -> None:
        with self.conn:
            self.conn.execute(
                "INSERT INTO alert_state (name, active, since, last_sent, detail) VALUES (?, ?, ?, ?, ?) "
                "ON CONFLICT (name) DO UPDATE SET active = excluded.active, since = excluded.since, "
                "last_sent = excluded.last_sent, detail = excluded.detail",
                (name, int(active), None if since is None else int(since),
                 None if last_sent is None else int(last_sent), detail),
            )

    def count(self, table: str) -> int:
        if table not in {"station_readings", "device_readings", "device_points", "api_calls", "alert_state"}:
            raise ValueError(table)
        return self.conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
