import pytest

from solar_monitor.alerts import AlertEngine, AlertSettings
from solar_monitor.status import Snapshot
from solar_monitor.storage import Storage

T0 = 1_800_000_000


def snap(now, *, soc=60.0, relay="Break", age=120):
    station = {"battery_soc": soc, "last_update_time": now - age, "generation_power": 0,
               "consumption_power": 500, "grid_power": None, "charge_power": None,
               "discharge_power": None, "battery_power": None}
    points = {} if relay is None else {"GridRelayStatus": {"value": relay}}
    return Snapshot(now=now, station=station, points=points, device_time=now - age)


@pytest.fixture
def engine():
    with Storage(":memory:") as db:
        yield AlertEngine(db, AlertSettings(battery_low_percent=20, battery_recover_margin=5,
                                            stale_minutes=20, repeat_minutes=60))


def test_nothing_to_say_in_normal_state(engine):
    assert engine.evaluate(snap(T0)) == []
    assert engine.evaluate(snap(T0 + 300)) == []


def test_low_battery_alert_repeats_after_cooldown_and_recovers_with_margin(engine):
    assert engine.evaluate(snap(T0, soc=19)) == ["🪫 Заряд батареи 19%, ниже порога 20%."]
    assert engine.evaluate(snap(T0 + 30 * 60, soc=18)) == []  # inside the 60 min pause
    assert engine.evaluate(snap(T0 + 61 * 60, soc=17)) == ["🪫 Напоминание: заряд батареи 17%, ниже порога 20%."]
    assert engine.evaluate(snap(T0 + 62 * 60, soc=22)) == []  # above threshold but below margin
    assert engine.evaluate(snap(T0 + 63 * 60, soc=25)) == ["✅ Заряд батареи восстановился: 25%."]
    assert engine.evaluate(snap(T0 + 64 * 60, soc=19)) == ["🪫 Заряд батареи 19%, ниже порога 20%."]


def test_grid_first_observation_is_silent(engine):
    assert engine.evaluate(snap(T0, relay="Break")) == []


def test_grid_lost_and_restored_once_each(engine):
    engine.evaluate(snap(T0, relay="Pull-in"))
    lost = engine.evaluate(snap(T0 + 300, relay="Break"))
    assert lost == ["⚡ Сеть пропала. Дом работает от батареи и солнца.\n🔋 60%"]
    assert engine.evaluate(snap(T0 + 600, relay="Break")) == []
    assert engine.evaluate(snap(T0 + 4 * 3600, relay="Break")) == []  # no reminders for the grid
    back = engine.evaluate(snap(T0 + 300 + 2 * 3600 + 15 * 60, relay="Pull-in"))
    assert back == ["✅ Сеть вернулась. Её не было 2 ч 15 мин.\n🔋 Батарея: 60%"]


def test_grid_unknown_relay_is_ignored(engine):
    engine.evaluate(snap(T0, relay="Pull-in"))
    assert engine.evaluate(snap(T0 + 300, relay=None)) == []
    assert engine.storage.get_alert_state("grid_off")["active"] == 0


def test_stale_data_alert_repeats_and_recovers(engine):
    first = engine.evaluate(snap(T0, age=21 * 60))
    assert first == ["📡 Нет новых данных уже 21 мин. Возможно, на станции нет интернета (или выключен логгер)."]
    assert engine.evaluate(snap(T0 + 10 * 60, age=31 * 60)) == []
    reminder = engine.evaluate(snap(T0 + 60 * 60, age=81 * 60))
    assert reminder[0].startswith("📡 Напоминание: нет новых данных уже 1 ч 21 мин")
    assert engine.evaluate(snap(T0 + 70 * 60, age=60)) == ["✅ Данные снова поступают (перерыв около 1 ч 31 мин)."]


def test_stale_data_mentions_cloud_error(engine):
    msgs = engine.evaluate(snap(T0, age=25 * 60), fetch_error="HTTP 503")
    assert "Облако Deye тоже не отвечает: HTTP 503" in msgs[0]


def test_old_values_do_not_trigger_battery_or_grid_alerts(engine):
    engine.evaluate(snap(T0, relay="Pull-in"))
    msgs = engine.evaluate(snap(T0 + 300, soc=5, relay="Break", age=30 * 60))
    assert len(msgs) == 1 and msgs[0].startswith("📡 Нет новых данных")


def test_state_survives_a_restart(tmp_path):
    path = tmp_path / "solar.db"
    settings = AlertSettings()
    with Storage(path) as db:
        assert AlertEngine(db, settings).evaluate(snap(T0, soc=10))
    with Storage(path) as db:
        assert AlertEngine(db, settings).evaluate(snap(T0 + 600, soc=10)) == []


def test_no_data_no_alerts(engine):
    assert engine.evaluate(Snapshot(now=T0)) == []


def test_battery_and_grid_alerts_say_how_long_the_battery_lasts():
    from solar_monitor.status import Snapshot
    with Storage(":memory:") as db:
        engine = AlertEngine(db, AlertSettings(battery_low_percent=30), reserve_percent=20, capacity_kwh=10)
        points = lambda relay: {k: {"value": v} for k, v in {  # noqa: E731
            "SOC": "28", "BatteryPower": "800", "GridRelayStatus": relay}.items()}
        assert engine.evaluate(Snapshot(now=T0, points=points("Pull-in"), device_time=T0)) == [
            "🪫 Заряд батареи 28%, ниже порога 30%.\n⏳ Хватит примерно на 1 ч 00 мин (при неизменной нагрузке)"]
        assert engine.evaluate(Snapshot(now=T0 + 300, points=points("Break"), device_time=T0 + 300)) == [
            "⚡ Сеть пропала. Дом работает от батареи и солнца.\n"
            "🔋 28%, хватит примерно на 1 ч 00 мин (при неизменной нагрузке)"]
