import json

import pytest

from conftest import load_fixture
from solar_monitor.storage import Storage, to_float

NOW = 1_796_667_000


@pytest.fixture
def db():
    with Storage(":memory:") as storage:
        yield storage


def test_station_reading_parsed_and_raw_kept(db):
    data = load_fixture("station_latest.json")

    assert db.save_station_reading(100001, data, NOW) is True

    row = db.latest_station_reading()
    assert row["station_id"] == 100001
    assert row["battery_soc"] == 52.0
    assert row["consumption_power"] == 704.0
    assert row["battery_power"] == 816.0
    assert row["grid_power"] is None  # null in the real response stays NULL
    assert row["last_update_time"] == 1796666898
    assert json.loads(row["raw_json"]) == data


def test_same_station_update_is_stored_once(db):
    data = load_fixture("station_latest.json")
    assert db.save_station_reading(100001, data, NOW) is True
    assert db.save_station_reading(100001, data, NOW + 300) is False
    assert db.count("station_readings") == 1


def test_device_reading_stores_all_points(db):
    item = load_fixture("device_latest.json")["deviceDataList"][0]

    assert db.save_device_reading(item, NOW) is True
    assert db.save_device_reading(item, NOW + 60) is False

    points = db.latest_device_points(item["deviceSn"])
    assert len(points) == len(item["dataList"])
    assert points["SOC"]["value_num"] == 52.0
    assert points["SOC"]["unit"] == "%"
    assert points["PVDailyPowerGenerationActive"]["value_num"] == 0.4
    assert points["GridRelayStatus"]["value"] == "Break"
    assert points["GridRelayStatus"]["value_num"] is None


def test_device_reading_tolerates_odd_points(db):
    item = {"deviceSn": "SN-X", "collectionTime": "123",
            "dataList": [{"key": "A", "value": None}, {"no_key": 1}, "junk", {"key": "B", "value": "1.5"}]}
    assert db.save_device_reading(item, NOW)
    points = db.latest_device_points("SN-X")
    assert set(points) == {"A", "B"}
    assert points["B"]["value_num"] == 1.5


def test_api_calls_counted_per_day_and_endpoint(db):
    day1 = 1_796_601_600  # 2026-12-07 00:00 UTC
    db.record_api_call("/v1.0/station/latest", day1 + 10)
    db.record_api_call("/v1.0/station/latest", day1 + 20)
    db.record_api_call("/v1.0/account/token", day1 + 30)
    db.record_api_call("/v1.0/station/latest", day1 + 86_400)

    assert db.api_calls_since("2026-12-07") == {"/v1.0/account/token": 1, "/v1.0/station/latest": 3}
    assert db.api_calls_since("2026-12-08") == {"/v1.0/station/latest": 1}


@pytest.mark.parametrize("raw, expected", [("8000.00", 8000.0), (52, 52.0), (None, None), ("Break", None),
                                           (True, None), ("", None)])
def test_to_float(raw, expected):
    assert to_float(raw) == expected


def test_file_database_is_created_with_parent_folder(tmp_path):
    path = tmp_path / "nested" / "solar.db"
    with Storage(path) as storage:
        storage.record_api_call("/v1.0/station/latest", NOW)
    assert path.exists()


def test_latest_device_reading_and_station_stats(db):
    db.save_device_reading(load_fixture("device_latest.json")["deviceDataList"][0], NOW)
    assert db.latest_device_reading()["collection_time"] == 1796666897

    base = load_fixture("station_latest.json")
    for i, (soc, pv) in enumerate([(40, 0), (75, 3200), (60, 1500)]):
        db.save_station_reading(1, {**base, "batterySOC": soc, "generationPower": pv,
                                    "lastUpdateTime": 1_000 + i * 300}, NOW)
    stats = db.station_stats_since(1_300)
    assert (stats["n"], stats["soc_min"], stats["soc_max"], stats["pv_peak"]) == (2, 60, 75, 3200)


def test_alert_state_roundtrip(db):
    assert db.get_alert_state("battery_low") is None
    db.set_alert_state("battery_low", active=True, since=100, last_sent=100, detail="18")
    db.set_alert_state("battery_low", active=True, since=100, last_sent=200, detail="17")
    row = db.get_alert_state("battery_low")
    assert (row["active"], row["since"], row["last_sent"], row["detail"]) == (1, 100, 200, "17")
