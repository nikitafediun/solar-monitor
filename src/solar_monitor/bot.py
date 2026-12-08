"""Telegram bot: /status, /today and alerts. Answers only TELEGRAM_ALLOWED_CHAT_ID.

Usage (from the project folder, with .venv active):

    python -m solar_monitor.bot --whoami   # print chat ids that wrote to the bot (setup helper)
    python -m solar_monitor.bot            # run the bot; it also collects data every
                                           # POLL_INTERVAL_MINUTES. Ctrl+C to stop.

The Telegram-specific code is kept thin; the logic lives in BotService,
status.py and alerts.py so it can be tested without a network.
"""
from __future__ import annotations

import argparse
import asyncio
import logging
import logging.handlers
import os
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Sequence

from dotenv import find_dotenv, load_dotenv
from telegram import Bot, Update
from telegram.ext import Application, ApplicationHandlerStop, CommandHandler, ContextTypes, TypeHandler

from .alerts import AlertEngine, AlertSettings
from .collector import Collector, Config, ConfigError, build, quiet_http_loggers
from .deye_client import DeyeApiError
from .status import Snapshot, format_status, format_today
from .storage import Storage

log = logging.getLogger("solar_monitor.bot")

HELP_TEXT = (
    "/status: что происходит сейчас\n"
    "/today: итоги за сегодня\n"
    "/help: эта подсказка\n\n"
    "Алерты приходят сами: низкий заряд батареи, сеть пропала или вернулась, нет новых данных."
)


def _env_number(env: Mapping[str, str], name: str, default: float | None) -> float | None:
    raw = env.get(name, "").strip()
    if not raw:
        return default
    try:
        return float(raw)
    except ValueError:
        raise ConfigError(f"{name} must be a number") from None


@dataclass(frozen=True)
class BotSettings:
    token: str = field(repr=False)
    allowed_chat_id: int
    reserve_percent: float = 20.0
    capacity_kwh: float | None = None
    alerts: AlertSettings = field(default_factory=AlertSettings)

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> "BotSettings":
        token = env.get("TELEGRAM_BOT_TOKEN", "").strip()
        if not token:
            raise ConfigError("missing in .env: TELEGRAM_BOT_TOKEN")
        chat_raw = env.get("TELEGRAM_ALLOWED_CHAT_ID", "").strip()
        if not chat_raw:
            raise ConfigError("missing in .env: TELEGRAM_ALLOWED_CHAT_ID (run: python -m solar_monitor.bot --whoami)")
        try:
            chat_id = int(chat_raw)
        except ValueError:
            raise ConfigError("TELEGRAM_ALLOWED_CHAT_ID must be a whole number") from None
        return cls(
            token=token,
            allowed_chat_id=chat_id,
            reserve_percent=_env_number(env, "BATTERY_RESERVE_PERCENT", 20.0),
            capacity_kwh=_env_number(env, "BATTERY_CAPACITY_KWH", None),
            alerts=AlertSettings(
                battery_low_percent=_env_number(env, "BATTERY_ALERT_PERCENT", 30.0),
                battery_recover_margin=_env_number(env, "BATTERY_RECOVER_MARGIN", 5.0),
                stale_minutes=_env_number(env, "STALE_DATA_MINUTES", 20.0),
                repeat_minutes=_env_number(env, "ALERT_REPEAT_MINUTES", 60.0),
            ),
        )


class BotService:
    """Everything the bot does, without Telegram."""

    def __init__(self, collector: Collector, storage: Storage, settings: BotSettings,
                 clock: Callable[[], float] = time.time) -> None:
        self.collector = collector
        self.storage = storage
        self.settings = settings
        self.engine = AlertEngine(storage, settings.alerts, reserve_percent=settings.reserve_percent,
                                  capacity_kwh=settings.capacity_kwh)
        self._clock = clock

    def snapshot(self) -> Snapshot:
        return Snapshot.from_storage(self.storage, now=self._clock())

    def status_text(self) -> str:
        return format_status(self.snapshot(), reserve_percent=self.settings.reserve_percent,
                             capacity_override_kwh=self.settings.capacity_kwh,
                             stale_minutes=self.settings.alerts.stale_minutes)

    def today_text(self) -> str:
        return format_today(self.snapshot(), self.storage, capacity_override_kwh=self.settings.capacity_kwh)

    def poll_cycle(self) -> list[str]:
        """Collect once (blocking, run it in a worker thread), then return alert messages."""
        error = None
        try:
            result = self.collector.collect_once()
            log.info("collected: %d station, %d device reading(s), %d API call(s)",
                     result.new_station_readings, result.new_device_readings, result.api_calls)
        except DeyeApiError as exc:
            error = str(exc)
            log.error("collection failed: %s", exc)
        return self.engine.evaluate(self.snapshot(), fetch_error=error)


# ----- Telegram glue ---------------------------------------------------------

def make_guard(allowed_chat_id: int):
    async def guard(update: object, context: ContextTypes.DEFAULT_TYPE) -> None:
        chat = getattr(update, "effective_chat", None)
        if chat is None or chat.id != allowed_chat_id:
            log.warning("ignored update from chat %s", getattr(chat, "id", None))
            raise ApplicationHandlerStop
    return guard


def make_command_handlers(service: BotService) -> dict[str, Callable]:
    async def reply(update: Update, text: str) -> None:
        await update.effective_message.reply_text(text)

    async def cmd_status(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        await reply(update, service.status_text())

    async def cmd_today(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        await reply(update, service.today_text())

    async def cmd_help(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        await reply(update, HELP_TEXT)

    return {"status": cmd_status, "today": cmd_today, "help": cmd_help, "start": cmd_help}


async def run_poll_cycle(service: BotService, bot: Any, chat_id: int) -> list[str]:
    messages = await asyncio.to_thread(service.poll_cycle)
    for text in messages:
        await bot.send_message(chat_id=chat_id, text=text)
    return messages


async def poll_forever(service: BotService, bot: Any, chat_id: int, interval_seconds: float) -> None:
    while True:
        try:
            await run_poll_cycle(service, bot, chat_id)
        except asyncio.CancelledError:
            raise
        except Exception:  # keep the bot alive; the error is in the log
            log.exception("poll cycle failed")
        await asyncio.sleep(interval_seconds)


def build_application(settings: BotSettings, service: BotService, interval_seconds: float) -> Application:
    tasks: list[asyncio.Task] = []

    async def post_init(app: Application) -> None:
        await app.bot.set_my_commands([("status", "что происходит сейчас"), ("today", "итоги за сегодня"),
                                       ("help", "подсказка")])
        await app.bot.send_message(settings.allowed_chat_id,
                                   f"Бот запущен. Сбор данных каждые {interval_seconds / 60:g} мин. /help")
        tasks.append(asyncio.create_task(
            poll_forever(service, app.bot, settings.allowed_chat_id, interval_seconds), name="poll"))

    async def post_stop(app: Application) -> None:
        for task in tasks:
            task.cancel()

    app = Application.builder().token(settings.token).post_init(post_init).post_stop(post_stop).build()
    app.add_handler(TypeHandler(Update, make_guard(settings.allowed_chat_id)), group=-1)
    for name, callback in make_command_handlers(service).items():
        app.add_handler(CommandHandler(name, callback))
    return app


# ----- --whoami ----------------------------------------------------------------

def format_chats(updates: Iterable[Any]) -> str:
    chats: dict[int, str] = {}
    for update in updates:
        chat = getattr(update, "effective_chat", None)
        if chat is None:
            continue
        name = " ".join(filter(None, [getattr(chat, "first_name", None), getattr(chat, "last_name", None)])) \
            or getattr(chat, "title", None) or ""
        username = getattr(chat, "username", None)
        chats[chat.id] = f"{chat.id}  ({chat.type}{', ' + name if name else ''}{', @' + username if username else ''})"
    if not chats:
        return ("Сообщений боту не найдено. Откройте бота в Telegram, нажмите Start или отправьте /start, "
                "затем запустите команду ещё раз.")
    return "Chat id тех, кто писал боту:\n" + "\n".join(chats.values())


async def whoami(token: str) -> str:
    async with Bot(token) as bot:
        updates = await bot.get_updates(timeout=0)
    return format_chats(updates)


# ----- entry point ---------------------------------------------------------------

LOG_FORMAT = "%(asctime)s %(levelname)s %(name)s: %(message)s"


def configure_logging(*, verbose: bool = False, log_file: Path | None = None) -> None:
    handlers: list[logging.Handler] = [logging.StreamHandler()]
    if log_file is not None:
        log_file.parent.mkdir(parents=True, exist_ok=True)
        handlers.append(logging.handlers.RotatingFileHandler(log_file, maxBytes=1_000_000, backupCount=3,
                                                             encoding="utf-8"))
    logging.basicConfig(level=logging.DEBUG if verbose else logging.INFO, format=LOG_FORMAT,
                        handlers=handlers, force=True)
    quiet_http_loggers()


def main(argv: Sequence[str] | None = None, *, env: Mapping[str, str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m solar_monitor.bot", description=__doc__.split("\n")[0])
    parser.add_argument("--whoami", action="store_true", help="print chat ids that wrote to the bot, then exit")
    parser.add_argument("-v", "--verbose", action="store_true")
    parser.add_argument("--log-file", type=Path, help="also write the log to this file (rotated at 1 MB, 3 kept)")
    args = parser.parse_args(argv)

    configure_logging(verbose=args.verbose, log_file=args.log_file)

    if env is None:
        load_dotenv(find_dotenv(usecwd=True))
        env = os.environ

    if args.whoami:
        token = env.get("TELEGRAM_BOT_TOKEN", "").strip()
        if not token:
            print("config error: missing in .env: TELEGRAM_BOT_TOKEN", file=sys.stderr)
            return 2
        print(asyncio.run(whoami(token)))
        return 0

    try:
        config = Config.from_env(env)
        settings = BotSettings.from_env(env)
    except ConfigError as exc:
        print(f"config error: {exc}", file=sys.stderr)
        return 2

    collector, storage = build(config, check_same_thread=False)
    with storage:
        service = BotService(collector, storage, settings)
        app = build_application(settings, service, config.poll_interval_minutes * 60)
        log.info("bot started; answering only the configured chat. Ctrl+C to stop.")
        app.run_polling(drop_pending_updates=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
