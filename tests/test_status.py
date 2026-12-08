import re

import pytest

from conftest import load_fixture
from solar_monitor.status import Snapshot, estimate_battery, fmt_duration, format_status, format_today
from solar_monitor.storage import Storage

STATION_TIME = 1796666898  # lastUpdateTime in the fixture
DEVICE_TIME = 1796666897   # collectionTime in the fixture


def device_item(**overrides):
    item = load_fixture("device_latest.json")["deviceDataList"][0]
    for point in item["dataList"]:
        if point["key"] in overrides:
            point["value"] = overrides[point["key"]]
    return item


@pytest.fixture
def storage():
    with Storage(":memory:") as db:
        yield db


def snapshot(storage, *, station=None, device=None, now=STATION_TIME + 120):
    storage.save_station_reading(100001, station or load_fixture("station_latest.json"), now)
    storage.save_device_reading(device or device_item(), now)
    return Snapshot.from_storage(storage, now=now)


def test_snapshot_reads_real_fields(storage):
    snap = snapshot(storage)
    assert snap.battery_soc == 52.0
    assert snap.load_power == 704.0
    assert snap.pv_power == 0.0
    assert snap.grid_relay == "Break"
    assert snap.grid_on is False
    assert snap.battery_flow == ("discharge", 816.0)
    assert snap.age_seconds == 120
    assert snap.generator_running is False
    assert snap.generator_seen is False  # GenDailyRunTime 12.8 h alone does not count as generator work


def test_grid_on_for_any_other_relay_value(storage):
    assert snapshot(storage, device=device_item(GridRelayStatus="Pull-in")).grid_on is True


def test_battery_estimate_math(storage):
    snap = snapshot(storage)
    est = estimate_battery(snap, reserve_percent=20)
    # capacity 200 Ah x 51.77 V = 10.354 kWh; usable (52-20)% = 3.313 kWh;
    # drain = measured discharge 816 W (house load is 704 W, the rest is inverter losses)
    assert est.capacity_kwh == pytest.approx(10.354)
    assert est.drain_source == "разряд батареи сейчас"
    assert est.hours == pytest.approx(0.32 * 10.354 / 0.816)


def test_battery_estimate_with_capacity_override_and_pv(storage):
    # no discharge reported: fall back to load - PV
    station = {**load_fixture("station_latest.json"), "generationPower": 204.0, "dischargePower": None,
               "batteryPower": None}
    device = device_item(BatteryPower=None)
    est = estimate_battery(snapshot(storage, station=station, device=device), reserve_percent=20,
                           capacity_override_kwh=10)
    assert est.capacity_source == "BATTERY_CAPACITY_KWH из .env"
    assert est.drain_source == "нагрузка минус солнце"
    assert est.hours == pytest.approx(3.2 / 0.5)


def test_battery_estimate_when_sun_covers_load(storage):
    station = {**load_fixture("station_latest.json"), "generationPower": 3000.0, "dischargePower": None,
               "batteryPower": -2200.0}
    est = estimate_battery(snapshot(storage, station=station), reserve_percent=20)
    assert est.pv_covers_load is True and est.hours is None


def test_battery_estimate_below_reserve_is_zero(storage):
    station = {**load_fixture("station_latest.json"), "batterySOC": 15.0}
    assert estimate_battery(snapshot(storage, station=station), reserve_percent=20).hours == 0


def test_status_text(storage):
    text = format_status(snapshot(storage), reserve_percent=20)
    assert "Солнце: 0 Вт" in text
    assert "Потребление дома: 704 Вт" in text
    assert "Батарея: 52%, разряжается 816 Вт" in text
    assert "Хватит примерно на 4 ч 04 мин" in text
    assert "примерно: (52% − 20% резерв) × 10,4 кВт·ч [200 А·ч × 51,8 В] ÷ 0,82 кВт (разряд батареи сейчас)" in text
    assert "Сеть (вход GRID): нет (реле: Break)" in text
    assert "Солнце за сегодня: 0,4 кВт·ч" in text
    assert "(2 мин назад)" in text
    assert "Генератор" not in text  # not running now
    assert "устарели" not in text


def test_status_shows_running_generator(storage):
    text = format_status(snapshot(storage, device=device_item(GenVoltage="231.0", GeneratorFrequency="50.0")),
                         reserve_percent=20)
    assert "Генератор: работает, 231 В, 50,0 Гц" in text


def test_status_warns_about_stale_data(storage):
    text = format_status(snapshot(storage, now=STATION_TIME + 25 * 60), reserve_percent=20, stale_minutes=20)
    assert "Возможно, на станции нет интернета" in text


def test_status_without_data(storage):
    assert "Данных пока нет" in format_status(Snapshot(now=0), reserve_percent=20)


def test_today_text(storage):
    snap = snapshot(storage)
    text = format_today(snap, storage)
    assert "Солнце: 0,4 кВт·ч" in text
    assert "Потребление дома: 4,8 кВт·ч" in text
    # one evening reading: the lifetime counters start there, and the text says so
    assert "Из сети: нет данных (мало замеров), в сеть: 0,0 кВт·ч" in text
    assert re.search(r"Батарея: заряжено 0,0 кВт·ч, отдано 0,0 кВт·ч\n  \(по общим счётчикам инвертора "
                     r"с \d\d:\d\d: замера около полуночи нет\)", text)
    assert "Генератор" not in text
    assert "Счётчик инвертора GenDailyRunTime: 12,8 ч (значение неясно, не обязательно работа генератора)" in text
    assert "заряд батареи от 52% до 52%" in text


@pytest.mark.parametrize("seconds, text", [(59, "1 мин"), (3600, "1 ч 00 мин"), (5 * 3600 + 7 * 60, "5 ч 07 мин"),
                                           (3 * 86400 + 7200, "3 д 2 ч")])
def test_fmt_duration(seconds, text):
    assert fmt_duration(seconds) == text


def test_today_shows_generator_when_it_produced_energy(storage):
    snap = snapshot(storage, device=device_item(DailyProductionGenerator="3.20"))
    assert "Генератор: 3,2 кВт·ч" in format_today(snap, storage)


def test_real_evening_values_grid_charging_and_induced_gen_voltage(storage):
    station = {**load_fixture("station_latest.json"), "chargePower": -3521.0, "dischargePower": None,
               "batteryPower": -3521.0, "generationPower": 0.0, "consumptionPower": 0.0, "batterySOC": 57.0}
    device = device_item(GenVoltage="103.2", GeneratorFrequency="0", GridRelayStatus="Pull-in")
    text = format_status(snapshot(storage, station=station, device=device), reserve_percent=20)
    assert "Батарея: 57%, заряжается 3,52 кВт" in text
    assert "Батарея заряжается, время разряда не считается" in text
    assert "Солнце сейчас покрывает" not in text
    assert "Генератор" not in text


def test_grid_on_hides_zero_load_and_standby_drain(storage):
    """With the grid on the inverter sees 0 W house load; 15 W from the battery is standby."""
    station = {**load_fixture("station_latest.json"), "chargePower": None, "dischargePower": 15.0,
               "batteryPower": 15.0, "generationPower": 0.0, "consumptionPower": 0.0, "batterySOC": 90.0}
    device = device_item(GridRelayStatus="Pull-in", TotalConsumptionPower="0", UPSLoadPower="0")
    text = format_status(snapshot(storage, station=station, device=device), reserve_percent=20)
    assert "Потребление дома: не видно, пока есть сеть" in text
    assert "Потребление дома: 0 Вт" not in text
    assert "Батарея почти не расходуется" in text
    assert "Хватит" not in text
