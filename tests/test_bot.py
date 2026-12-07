"""Bot tests: Telegram objects are replaced by small stubs, nothing goes to the network."""
import asyncio
import logging
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from telegram.ext import ApplicationHandlerStop, CommandHandler, TypeHandler

from conftest import FakeResponse, load_fixture, token_response
from solar_monitor.bot import (BotService, BotSettings, build_application, format_chats, main, make_command_handlers,
                               make_guard, run_poll_cycle)
from solar_monitor.collector import Collector, ConfigError, quiet_http_loggers
from solar_monitor.storage import Storage

OWNER = 111222333
NOW = 1796666898 + 120  # two minutes after the fixture's lastUpdateTime
ENV = {"TELEGRAM_BOT_TOKEN": "123456:TEST-TOKEN", "TELEGRAM_ALLOWED_CHAT_ID": str(OWNER)}


def fake_update(chat_id):
    return SimpleNamespace(effective_chat=SimpleNamespace(id=chat_id),
                           effective_message=SimpleNamespace(reply_text=AsyncMock()))


def add_happy_path(session):
    session.add("/v1.0/account/token", token_response())
    session.add("/v1.0/station/list", FakeResponse(200, load_fixture("station_list.json")))
    session.add("/v1.0/station/device", FakeResponse(200, load_fixture("station_device.json")))
    session.add("/v1.0/station/latest", FakeResponse(200, load_fixture("station_latest.json")))
    session.add("/v1.0/device/latest", FakeResponse(200, load_fixture("device_latest.json")))


@pytest.fixture
def service(make_client, clock):
    clock.now = NOW
    # same as the real bot: the collector runs in a worker thread
    with Storage(":memory:", check_same_thread=False) as storage:
        collector = Collector(make_client(), storage, clock=clock)
        yield BotService(collector, storage, BotSettings.from_env(ENV), clock=clock)


# ----- settings --------------------------------------------------------------

def test_settings_defaults_and_repr_hides_token():
    settings = BotSettings.from_env(ENV)
    assert settings.allowed_chat_id == OWNER
    assert settings.reserve_percent == 20 and settings.alerts.battery_low_percent == 30
    assert settings.alerts.stale_minutes == 20
    assert "TEST-TOKEN" not in repr(settings)


@pytest.mark.parametrize("env, message", [
    ({}, "TELEGRAM_BOT_TOKEN"),
    ({"TELEGRAM_BOT_TOKEN": "x"}, "TELEGRAM_ALLOWED_CHAT_ID"),
    ({"TELEGRAM_BOT_TOKEN": "x", "TELEGRAM_ALLOWED_CHAT_ID": "@me"}, "whole number"),
    ({**ENV, "BATTERY_RESERVE_PERCENT": "twenty"}, "BATTERY_RESERVE_PERCENT"),
])
def test_settings_errors(env, message):
    with pytest.raises(ConfigError, match=message):
        BotSettings.from_env(env)


# ----- only the owner ----------------------------------------------------------

def test_guard_lets_owner_through():
    asyncio.run(make_guard(OWNER)(fake_update(OWNER), None))


@pytest.mark.parametrize("update", [fake_update(999), SimpleNamespace(effective_chat=None), object()])
def test_guard_stops_everyone_else(update):
    with pytest.raises(ApplicationHandlerStop):
        asyncio.run(make_guard(OWNER)(update, None))


def test_application_wiring_puts_guard_before_commands(service):
    app = build_application(BotSettings.from_env(ENV), service, 300)
    assert isinstance(app.handlers[-1][0], TypeHandler)
    commands = {c for h in app.handlers[0] if isinstance(h, CommandHandler) for c in h.commands}
    assert commands == {"status", "today", "help", "start"}


# ----- commands ------------------------------------------------------------------

def test_status_command_replies_with_current_values(service, session):
    add_happy_path(session)
    service.collector.collect_once()
    update = fake_update(OWNER)

    asyncio.run(make_command_handlers(service)["status"](update, None))

    text = update.effective_message.reply_text.await_args.args[0]
    assert "Батарея: 52%" in text and "Хватит примерно на" in text and "реле: Break" in text


def test_today_command(service, session):
    add_happy_path(session)
    service.collector.collect_once()
    update = fake_update(OWNER)
    asyncio.run(make_command_handlers(service)["today"](update, None))
    assert "Потребление дома: 4,8 кВт·ч" in update.effective_message.reply_text.await_args.args[0]


def test_status_before_any_data(service):
    update = fake_update(OWNER)
    asyncio.run(make_command_handlers(service)["status"](update, None))
    assert "Данных пока нет" in update.effective_message.reply_text.await_args.args[0]


# ----- polling and alerts ----------------------------------------------------------

def test_poll_cycle_sends_alerts_to_owner_only(service, session, clock):
    add_happy_path(session)
    bot = SimpleNamespace(send_message=AsyncMock())

    first = asyncio.run(run_poll_cycle(service, bot, OWNER))
    assert first == []  # grid already off at start: remembered silently

    clock.now += 30 * 60  # cloud keeps returning the same old reading
    msgs = asyncio.run(run_poll_cycle(service, bot, OWNER))
    assert len(msgs) == 1 and msgs[0].startswith("Нет новых данных")
    bot.send_message.assert_awaited_once_with(chat_id=OWNER, text=msgs[0])


def test_poll_cycle_reports_cloud_error_in_stale_alert(service, session, clock):
    add_happy_path(session)
    service.poll_cycle()
    session.queues["/v1.0/station/latest"] = [FakeResponse(200, {"success": False, "code": "9", "msg": "down"})]
    clock.now += 30 * 60
    msgs = service.poll_cycle()
    assert "Облако Deye тоже не отвечает" in msgs[0]


# ----- helpers -------------------------------------------------------------------

def test_format_chats_lists_unique_chats():
    chat = SimpleNamespace(id=OWNER, type="private", first_name="Nik", last_name=None, title=None, username="nik")
    updates = [SimpleNamespace(effective_chat=chat), SimpleNamespace(effective_chat=chat),
               SimpleNamespace(effective_chat=None)]
    text = format_chats(updates)
    assert text.count(str(OWNER)) == 1 and "@nik" in text


def test_format_chats_when_nobody_wrote():
    assert "/start" in format_chats([])


def test_http_loggers_are_quiet_so_the_token_never_hits_the_log():
    logging.getLogger("httpx").setLevel(logging.DEBUG)
    quiet_http_loggers()
    assert logging.getLogger("httpx").getEffectiveLevel() >= logging.WARNING


def test_main_reports_missing_bot_settings(capsys):
    env = {"DEYE_BASE_URL": "https://x.test", "DEYE_APP_ID": "a", "DEYE_APP_SECRET": "b",
           "DEYE_EMAIL": "c@example.com", "DEYE_PASSWORD": "d"}
    assert main([], env=env) == 2
    assert "TELEGRAM_BOT_TOKEN" in capsys.readouterr().err


def test_main_whoami_needs_token(capsys):
    assert main(["--whoami"], env={}) == 2


def test_configure_logging_writes_file_and_keeps_http_quiet(tmp_path):
    from solar_monitor.bot import configure_logging

    log_file = tmp_path / "logs" / "bot.log"
    configure_logging(log_file=log_file)
    logging.getLogger("solar_monitor.bot").info("hello from test")
    logging.getLogger("httpx").info("POST https://api.telegram.org/bot123:SECRET/getMe")
    for handler in logging.getLogger().handlers:
        handler.flush()
    text = log_file.read_text()
    assert "hello from test" in text
    assert "SECRET" not in text
    configure_logging()  # back to console only for the other tests
