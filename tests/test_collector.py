import pytest

from conftest import FakeResponse, load_fixture, token_response
from solar_monitor.collector import Collector, Config, ConfigError, build, format_cycle, main, run_loop
from solar_monitor.deye_client import DeyeApiError
from solar_monitor.storage import Storage

ENV = {
    "DEYE_BASE_URL": "https://eu1.deyecloud.test",
    "DEYE_APP_ID": "app-id",
    "DEYE_APP_SECRET": "app-secret",
    "DEYE_EMAIL": "user@example.com",
    "DEYE_PASSWORD": "pw",
}


def ok(name):
    return FakeResponse(200, load_fixture(name))


def add_happy_path(session):
    session.add("/v1.0/account/token", token_response())
    session.add("/v1.0/station/list", ok("station_list.json"))
    session.add("/v1.0/station/device", ok("station_device.json"))
    session.add("/v1.0/station/latest", ok("station_latest.json"))
    session.add("/v1.0/device/latest", ok("device_latest.json"))


@pytest.fixture
def collector(make_client, clock):
    with Storage(":memory:") as storage:
        yield Collector(make_client(), storage, inventory_refresh_hours=6, clock=clock)


def test_one_cycle_stores_station_and_inverter_readings(collector, session):
    add_happy_path(session)

    result = collector.collect_once()

    assert result.new_station_readings == 1
    assert result.new_device_readings == 1
    assert collector.storage.latest_station_reading()["battery_soc"] == 52.0
    assert collector.storage.latest_device_points()["SOC"]["value_num"] == 52.0
    # token, station list, device list, station latest, device latest
    assert result.api_calls == 5


def test_only_inverter_serials_are_read(collector, session):
    add_happy_path(session)
    collector.collect_once()
    req = [r for r in session.requests if r["path"] == "/v1.0/device/latest"][0]
    assert req["json"] == {"deviceList": ["SN-INVERTER-02"]}


def test_inventory_is_cached_between_cycles_and_refreshed_later(collector, session, clock):
    add_happy_path(session)

    collector.collect_once()
    clock.now += 300
    second = collector.collect_once()
    assert second.api_calls == 2  # only station/latest and device/latest
    assert session.paths().count("/v1.0/station/list") == 1

    clock.now += 6 * 3600
    collector.collect_once()
    assert session.paths().count("/v1.0/station/list") == 2
    assert session.paths().count("/v1.0/station/device") == 2


def test_repeated_data_is_not_stored_twice(collector, session, clock):
    add_happy_path(session)
    collector.collect_once()
    clock.now += 120
    result = collector.collect_once()
    assert (result.new_station_readings, result.new_device_readings) == (0, 0)
    assert collector.storage.count("station_readings") == 1


def test_config_from_env_defaults():
    config = Config.from_env(ENV)
    assert config.poll_interval_minutes == 5.0
    assert str(config.db_path) == "data/solar.db"
    assert config.inventory_refresh_hours == 6.0


def test_config_repr_hides_secrets():
    text = repr(Config.from_env(ENV))
    assert "app-secret" not in text and "user@example.com" not in text and "'pw'" not in text


def test_config_reports_missing_names_without_values():
    with pytest.raises(ConfigError, match="DEYE_APP_SECRET"):
        Config.from_env({**ENV, "DEYE_APP_SECRET": ""})


@pytest.mark.parametrize("value", ["1", "0.5", "abc"])
def test_config_rejects_too_fast_or_bad_interval(value):
    with pytest.raises(ConfigError):
        Config.from_env({**ENV, "POLL_INTERVAL_MINUTES": value})


def test_api_calls_are_persisted(tmp_path, session, clock):
    add_happy_path(session)
    config = Config.from_env({**ENV, "SOLAR_DB_PATH": str(tmp_path / "solar.db")})
    collector, storage = build(config, session=session, clock=clock, sleep=lambda s: None)
    with storage:
        collector.collect_once()
        calls = storage.api_calls_since("2000-01-01")
    assert sum(calls.values()) == 5
    assert calls["/v1.0/account/token"] == 1


def test_loop_keeps_going_after_a_failed_cycle_and_waits_the_interval(collector, session, clock):
    add_happy_path(session)
    session.queues["/v1.0/station/latest"] = [FakeResponse(200, {"success": False, "code": "1", "msg": "x"}),
                                              ok("station_latest.json")]
    sleeps = []

    run_loop(collector, 300, clock=clock, sleep=sleeps.append, max_cycles=2)

    assert sleeps == [300]
    assert collector.storage.count("station_readings") == 1


def test_format_cycle_mentions_key_values(collector, session):
    add_happy_path(session)
    text = format_cycle(collector.collect_once())
    assert "battery 52%" in text and "load 704 W" in text and "grid n/a" in text


def test_main_once_and_stats(tmp_path, session, capsys):
    add_happy_path(session)
    env = {**ENV, "SOLAR_DB_PATH": str(tmp_path / "solar.db")}

    assert main(["--once"], env=env, session=session) == 0
    assert "1 new station reading" in capsys.readouterr().out

    assert main(["--stats"], env=env, session=session) == 0
    out = capsys.readouterr().out
    assert "API calls this month" in out and "latest reading: battery 52.0%" in out


def test_main_once_returns_1_on_api_failure(tmp_path, session, capsys):
    session.add("/v1.0/account/token", FakeResponse(200, {"success": False, "code": "2101019", "msg": "no"}))
    env = {**ENV, "SOLAR_DB_PATH": str(tmp_path / "solar.db")}
    assert main(["--once"], env=env, session=session) == 1
    assert "collection failed" in capsys.readouterr().err


def test_main_config_error_returns_2(capsys):
    assert main(["--once"], env={}) == 2
    assert "missing in .env" in capsys.readouterr().err
