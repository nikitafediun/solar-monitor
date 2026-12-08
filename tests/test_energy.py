"""Energy figures on the real readings of 2026-12-08 (tests/fixtures/energy_day.json)."""
import re
from datetime import datetime, timedelta

import pytest

from conftest import load_fixture
from solar_monitor.energy import EnergyPoint, balance, compute_day_energy
from solar_monitor.status import Snapshot, format_today, start_of_day, today_text
from solar_monitor.storage import Storage

MIDNIGHT = 1_796_680_800  # 2026-12-08 00:00 in Kyiv; the computation itself does not depend on the time zone
CAPACITY = 10.0


def dec8(midnight: float = MIDNIGHT) -> list[EnergyPoint]:
    rows = load_fixture("energy_day.json")["rows"]
    return [EnergyPoint(t=midnight + t, soc=soc, grid_w=g, charge_total=ch, discharge_total=dis)
            for t, soc, g, ch, dis in rows]


def test_lifetime_counters_count_charging_from_the_grid():
    e = compute_day_energy(dec8(), MIDNIGHT, CAPACITY)
    assert e.baseline_at == MIDNIGHT + 3 and e.baseline_at_midnight
    assert e.charged == pytest.approx(6.5)       # 1285.0 - 1278.5; the inverter's daily counter said 0.1
    assert e.discharged == pytest.approx(4.0)    # 859.8 - 855.8


def test_grid_import_is_estimated_from_power():
    e = compute_day_energy(dec8(), MIDNIGHT, CAPACITY)
    assert 6.8 < e.grid_in < 7.2                 # DailyEnergyPurchased said 0.0
    assert e.grid_from == MIDNIGHT and e.grid_from_midnight
    assert e.gaps == []


def test_balance_of_that_day_is_in_order():
    b = compute_day_energy(dec8(), MIDNIGHT, CAPACITY).balance
    assert (b.soc_start, b.soc_end, b.expected, b.ok) == (75, 95, 100, True)
    assert b.tolerance == pytest.approx(18.5)


def test_balance_flags_the_wrong_daily_counter():
    b = balance(75, 95, 0.1, 4.0, CAPACITY)
    assert not b.ok and round(b.expected) == 36


def test_balance_allows_small_drift_and_needs_a_capacity():
    assert balance(95, 90, 0.2, 0.3, CAPACITY).ok
    assert balance(75, 95, 6.5, 4.0, None) is None


def test_no_reading_near_midnight_says_from_when():
    late = [p for p in dec8() if p.t >= MIDNIGHT + 3 * 3600]
    e = compute_day_energy(late, MIDNIGHT, CAPACITY)
    assert not e.baseline_at_midnight and e.baseline_at == late[0].t
    assert not e.grid_from_midnight and e.grid_from == late[0].t


def test_reading_long_before_midnight_is_not_a_start():
    e = compute_day_energy([EnergyPoint(MIDNIGHT - 3600, 50, 0, 1, 1)], MIDNIGHT, CAPACITY)
    assert e.baseline_at is None and e.charged is None


def test_long_gaps_are_reported_not_filled():
    holey = [p for p in dec8() if p.t < MIDNIGHT + 3600 or p.t > MIDNIGHT + 3 * 3600]
    e = compute_day_energy(holey, MIDNIGHT, CAPACITY)
    assert len(e.gaps) == 1
    assert e.gaps[0][0] < MIDNIGHT + 3600 and e.gaps[0][1] > MIDNIGHT + 3 * 3600
    assert e.grid_in < compute_day_energy(dec8(), MIDNIGHT, CAPACITY).grid_in
    assert e.charged == pytest.approx(6.5)


def test_export_and_missing_grid_power_are_ignored():
    pts = [EnergyPoint(MIDNIGHT, 50, 1000, None, None), EnergyPoint(MIDNIGHT + 300, 50, None, None, None),
           EnergyPoint(MIDNIGHT + 600, 50, 1000, None, None), EnergyPoint(MIDNIGHT + 900, 50, -5000, None, None)]
    assert compute_day_energy(pts, MIDNIGHT, CAPACITY).grid_in == pytest.approx(0.208, abs=1e-3)


def test_counter_going_backwards_gives_no_figure():
    pts = [EnergyPoint(MIDNIGHT, 50, 0, 100, 50), EnergyPoint(MIDNIGHT + 300, 50, 0, 3, 51)]
    e = compute_day_energy(pts, MIDNIGHT, CAPACITY)
    assert e.charged is None and e.discharged == pytest.approx(1) and e.balance is None


def test_nothing_without_data():
    e = compute_day_energy([], MIDNIGHT, CAPACITY)
    assert (e.charged, e.discharged, e.grid_in, e.gaps, e.balance) == (None, None, None, [], None)


LOCAL_MIDNIGHT = start_of_day(datetime(2026, 12, 8, 12).timestamp())  # texts print local time
STATS = {"n": 253, "soc_min": 59, "soc_max": 96, "pv_peak": 160}


def _summary_snapshot() -> Snapshot:
    at = LOCAL_MIDNIGHT + 21 * 3600
    values = {"DailyChargingEnergy": "0.10", "DailyDischargingEnergy": "4.00", "DailyGridFeedIn": "0.00",
              "PVDailyPowerGenerationActive": "0.10", "DailyConsumption": "4.80", "GenDailyRunTime": "7.90",
              "SOC": "95"}
    return Snapshot(now=at + 60, points={k: {"value": v} for k, v in values.items()}, device_time=at)


def test_today_text_for_8_december():
    text = today_text(_summary_snapshot(), STATS, compute_day_energy(dec8(LOCAL_MIDNIGHT), LOCAL_MIDNIGHT, CAPACITY))
    assert text.split("\n") == [
        "📅 Сегодня, 8 декабря",
        "",
        "☀️ Солнце: 0,1 кВт·ч (пик 160 Вт)",
        "🔋 Батарея: сейчас 95% (за день 59–96%)",
        "   заряжено 6,5 · отдано 4,0 кВт·ч ✅ сходится",
        "🔌 Из сети: ≈7,0 кВт·ч · в сеть: 0,0",
        "   Это только то, что взял инвертор, а не весь дом",
        "🏠 Дом: 4,8 кВт·ч (видно только при отключениях)",
        "",
        "ℹ️ Данные от 21:00 (1 мин назад)",
    ]


def test_today_text_names_start_gaps_and_failed_balance():
    m = LOCAL_MIDNIGHT
    holey = [p for p in dec8(m) if p.t >= m + 3 * 3600 and not m + 10 * 3600 <= p.t <= m + 12 * 3600]
    e = compute_day_energy(holey, m, CAPACITY)
    e.balance = balance(75, 95, 0.1, 4.0, CAPACITY)
    text = today_text(_summary_snapshot(), STATS, e)
    assert re.search(r"\n⚠️ Счёт с 03:0\d: замера около полуночи нет\n", text)
    assert re.search(r"\n⚠️ Пропуски в замерах, не учтены: 09:5\d–12:0\d\n", text)
    assert "\n⚠️ Цифры батареи не сходятся: 75% → 95%, а по счётчикам должно быть ≈36%\n" in text
    assert "✅" not in text


def test_today_text_falls_back_to_daily_counters():
    pts = [EnergyPoint(p.t, p.soc, p.grid_w, None, None) for p in dec8(LOCAL_MIDNIGHT)]
    text = today_text(_summary_snapshot(), STATS, compute_day_energy(pts, LOCAL_MIDNIGHT, CAPACITY))
    assert "   заряжено 0,1 · отдано 4,0 кВт·ч\n" in text
    assert "🔌 Из сети: ≈7,0 кВт·ч" in text
    assert "⚠️ Заряд и отдача из дневных счётчиков инвертора: зарядку от сети они не видят" in text
    assert "🔌 Из сети: нет данных · в сеть: 0,0" in today_text(_summary_snapshot(), STATS, None)


def _device_item(t: float, soc, grid_w, ch, dis) -> dict:
    item = load_fixture("device_latest.json")["deviceDataList"][0]
    item["collectionTime"] = int(t)
    values = {"SOC": soc, "TotalGridPower": grid_w, "TotalChargeEnergy": ch, "TotalDischargeEnergy": dis,
              "DailyChargingEnergy": "0.10", "DailyDischargingEnergy": "4.00"}
    for point in item["dataList"]:
        if point["key"] in values:
            point["value"] = str(values[point["key"]])
    return item


def test_today_from_storage_uses_the_lifetime_counters():
    # the same day replayed into SQLite, with "today" in the machine's own time zone
    midnight = start_of_day(datetime(2026, 12, 8, 12).timestamp())
    with Storage(":memory:") as storage:
        for p in dec8(midnight):
            storage.save_device_reading(_device_item(p.t, p.soc, p.grid_w, p.charge_total, p.discharge_total), p.t)
        at = (datetime.fromtimestamp(midnight) + timedelta(hours=21, minutes=1)).timestamp()
        text = format_today(Snapshot.from_storage(storage, now=at), storage, capacity_override_kwh=CAPACITY)
    assert "   заряжено 6,5 · отдано 4,0 кВт·ч ✅ сходится" in text
    assert "🔌 Из сети: ≈7,0 кВт·ч" in text
    assert "GenDailyRunTime" not in text  # the Worker shows it under the battery button


def test_today_falls_back_when_the_query_fails(monkeypatch):
    with Storage(":memory:") as storage:
        storage.save_device_reading(_device_item(MIDNIGHT + 3600, 80, 0, 10, 5), MIDNIGHT + 3600)
        monkeypatch.setattr(storage, "energy_points_since", lambda since: (_ for _ in ()).throw(RuntimeError("boom")))
        text = format_today(Snapshot.from_storage(storage, now=MIDNIGHT + 3700), storage)
    assert "   заряжено 0,1 · отдано 4,0 кВт·ч" in text
    assert "⚠️ Заряд и отдача из дневных счётчиков инвертора" in text
