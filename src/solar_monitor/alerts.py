"""Alerts with cooldown: low battery, grid lost/restored, no new data.

State lives in the SQLite table alert_state, so a restart neither repeats an
alert too early nor forgets that the grid was already off.

Rules:
- battery_low: SOC below BATTERY_ALERT_PERCENT. Repeats every
  ALERT_REPEAT_MINUTES while it lasts. Clears when SOC is back at
  threshold + BATTERY_RECOVER_MARGIN (avoids flapping around the threshold).
- grid_off: inverter GridRelayStatus is "Break". One message when the grid is
  lost and one when it returns (with the outage length). The very first
  observation after start is recorded silently.
- stale_data: the newest cloud timestamp is older than STALE_DATA_MINUTES.
  Repeats with the cooldown. While data is stale, battery and grid rules are
  not evaluated, because the values are old.
"""
from __future__ import annotations

from dataclasses import dataclass

from .status import Snapshot, drain_hours, fmt_duration
from .storage import Storage

BATTERY_LOW = "battery_low"
GRID_OFF = "grid_off"
STALE_DATA = "stale_data"


@dataclass(frozen=True)
class AlertSettings:
    battery_low_percent: float = 30.0
    battery_recover_margin: float = 5.0
    stale_minutes: float = 20.0
    repeat_minutes: float = 60.0


class AlertEngine:
    def __init__(self, storage: Storage, settings: AlertSettings, *, reserve_percent: float = 20.0,
                 capacity_kwh: float | None = None) -> None:
        self.storage = storage
        self.settings = settings
        self.reserve_percent = reserve_percent    # for "хватит примерно на ..." in the battery and grid alerts
        self.capacity_kwh = capacity_kwh

    def _runtime_note(self, snap: Snapshot, prefix: str) -> str:
        hours = drain_hours(snap, self.reserve_percent, self.capacity_kwh)
        return "" if hours is None else f"{prefix}{fmt_duration(hours * 3600)} (при неизменной нагрузке)"

    def evaluate(self, snap: Snapshot, *, fetch_error: str | None = None) -> list[str]:
        """Return the messages to send now and update the stored state."""
        if not snap.has_data:
            return []
        messages = self._stale(snap, fetch_error)
        if self._is_active(STALE_DATA):
            return messages
        messages += self._battery(snap)
        messages += self._grid(snap)
        return messages

    # ----- helpers ---------------------------------------------------------

    def _is_active(self, name: str) -> bool:
        row = self.storage.get_alert_state(name)
        return bool(row and row["active"])

    def _due(self, last_sent: float | None, now: float) -> bool:
        return last_sent is None or now - last_sent >= self.settings.repeat_minutes * 60

    # ----- rules -------------------------------------------------------------

    def _stale(self, snap: Snapshot, fetch_error: str | None) -> list[str]:
        now, age = snap.now, snap.age_seconds
        row = self.storage.get_alert_state(STALE_DATA)
        active = bool(row and row["active"])
        is_stale = age is not None and age > self.settings.stale_minutes * 60
        if is_stale:
            if active and not self._due(row["last_sent"], now):
                return []
            since = row["since"] if active else now - age
            self.storage.set_alert_state(STALE_DATA, active=True, since=since, last_sent=now)
            text = (f"{'Напоминание: нет' if active else 'Нет'} новых данных уже {fmt_duration(age)}. "
                    f"Возможно, на станции нет интернета (или выключен логгер).")
            if fetch_error:
                text += f"\nОблако Deye тоже не отвечает: {fetch_error}"
            return [f"📡 {text}"]
        if active:
            self.storage.set_alert_state(STALE_DATA, active=False, since=None, last_sent=now)
            return [f"✅ Данные снова поступают (перерыв около {fmt_duration(now - row['since'])})."]
        return []

    def _battery(self, snap: Snapshot) -> list[str]:
        soc, now = snap.battery_soc, snap.now
        if soc is None:
            return []
        s = self.settings
        row = self.storage.get_alert_state(BATTERY_LOW)
        active = bool(row and row["active"])
        if soc < s.battery_low_percent:
            if active and not self._due(row["last_sent"], now):
                return []
            since = row["since"] if active else now
            self.storage.set_alert_state(BATTERY_LOW, active=True, since=since, last_sent=now, detail=f"{soc:.0f}")
            prefix = "Напоминание: заряд" if active else "Заряд"
            return [f"🪫 {prefix} батареи {soc:.0f}%, ниже порога {s.battery_low_percent:.0f}%."
                    + self._runtime_note(snap, "\n⏳ Хватит примерно на ")]
        if active and soc >= s.battery_low_percent + s.battery_recover_margin:
            self.storage.set_alert_state(BATTERY_LOW, active=False, since=None, last_sent=now)
            return [f"✅ Заряд батареи восстановился: {soc:.0f}%."]
        return []

    def _grid(self, snap: Snapshot) -> list[str]:
        grid_on, now = snap.grid_on, snap.now
        if grid_on is None:
            return []
        row = self.storage.get_alert_state(GRID_OFF)
        if row is None:  # first observation: remember silently
            self.storage.set_alert_state(GRID_OFF, active=not grid_on, since=now if not grid_on else None,
                                         last_sent=None, detail=snap.grid_relay)
            return []
        was_off = bool(row["active"])
        if not grid_on and not was_off:
            self.storage.set_alert_state(GRID_OFF, active=True, since=now, last_sent=now, detail=snap.grid_relay)
            text = "⚡ Сеть пропала. Дом работает от батареи и солнца."
            if snap.battery_soc is not None:
                text += f"\n🔋 {snap.battery_soc:.0f}%" + self._runtime_note(snap, ", хватит примерно на ")
            return [text]
        if grid_on and was_off:
            self.storage.set_alert_state(GRID_OFF, active=False, since=None, last_sent=now, detail=snap.grid_relay)
            text = "✅ Сеть вернулась."
            if row["since"]:
                text += f" Её не было {fmt_duration(now - row['since'])}."
            if snap.battery_soc is not None:
                text += f"\n🔋 Батарея: {snap.battery_soc:.0f}%"
            return [text]
        return []
