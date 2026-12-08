"""Turn stored readings into the texts of /status and /today.

Only data-point keys seen in real responses are used (see
docs/DEYE_API_NOTES.md). Bot texts are in Russian because the bot talks to
the owner.
"""
from __future__ import annotations

import logging
import math
import time
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Mapping

from .energy import BASELINE_TOLERANCE_S, MAX_GAP_S, DayEnergy, EnergyPoint, compute_day_energy
from .storage import Storage, to_float

log = logging.getLogger(__name__)

# Only "Break" (relay open, no grid) has been seen in real data so far.
GRID_RELAY_OPEN = {"break"}
GEN_VOLTAGE_PRESENT = 100.0  # volts on the GEN input that mean "generator is there"


@dataclass
class Snapshot:
    """Latest known state: station totals plus the inverter's data points."""

    now: float
    station: Mapping[str, Any] | None = None
    points: Mapping[str, Mapping[str, Any]] = field(default_factory=dict)
    device_time: float | None = None

    @classmethod
    def from_storage(cls, storage: Storage, now: float | None = None) -> "Snapshot":
        reading = storage.latest_device_reading()
        return cls(
            now=time.time() if now is None else now,
            station=storage.latest_station_reading(),
            points=storage.latest_device_points(),
            device_time=None if reading is None else to_float(reading["collection_time"]),
        )

    # ----- raw access ----------------------------------------------------

    def num(self, key: str) -> float | None:
        point = self.points.get(key)
        return None if point is None else to_float(point["value"])

    def text(self, key: str) -> str | None:
        point = self.points.get(key)
        return None if point is None or point["value"] is None else str(point["value"])

    def station_num(self, column: str) -> float | None:
        if self.station is None:
            return None
        return to_float(self.station[column])

    # ----- derived values ------------------------------------------------

    @property
    def has_data(self) -> bool:
        return self.station is not None or bool(self.points)

    @property
    def data_time(self) -> float | None:
        """Newest timestamp the cloud reported for any stored reading."""
        times = [t for t in (self.station_num("last_update_time"), self.device_time) if t is not None]
        return max(times) if times else None

    @property
    def age_seconds(self) -> float | None:
        t = self.data_time
        return None if t is None else max(0.0, self.now - t)

    @property
    def battery_soc(self) -> float | None:
        soc = self.station_num("battery_soc")
        return soc if soc is not None else self.num("SOC")

    @property
    def pv_power(self) -> float | None:
        pv = self.station_num("generation_power")
        return pv if pv is not None else self.num("TotalDCInputPower")

    @property
    def load_power(self) -> float | None:
        load = self.station_num("consumption_power")
        return load if load is not None else self.num("TotalConsumptionPower")

    @property
    def grid_power(self) -> float | None:
        grid = self.station_num("grid_power")
        return grid if grid is not None else self.num("TotalGridPower")

    @property
    def grid_relay(self) -> str | None:
        return self.text("GridRelayStatus")

    @property
    def grid_on(self) -> bool | None:
        """False if the grid relay is open ("Break"), True for any other value, None if unknown."""
        relay = self.grid_relay
        if relay is None or not relay.strip():
            return None
        return relay.strip().lower() not in GRID_RELAY_OPEN

    @property
    def load_hidden_by_grid(self) -> bool:
        """With the grid on, this house runs from the grid directly and the inverter reports 0 W load."""
        return self.grid_on is True and not self.load_power

    @property
    def battery_flow(self) -> tuple[str, float] | None:
        """("discharge" | "charge" | "idle", watts). Positive batteryPower was seen while discharging."""
        discharge = self.station_num("discharge_power")
        charge = self.station_num("charge_power")
        # the station reports chargePower as a negative number while charging
        if discharge:
            return "discharge", abs(discharge)
        if charge:
            return "charge", abs(charge)
        power = self.station_num("battery_power")
        if power is None:
            power = self.num("BatteryPower")
        if power is None:
            return None
        if power > 0:
            return "discharge", power
        if power < 0:
            return "charge", -power
        return "idle", 0.0

    @property
    def generator_running(self) -> bool:
        freq = self.num("GeneratorFrequency") or 0.0
        # 103-122 V at 0 Hz was seen with the generator off (induced voltage): a frequency is required
        voltage = self.num("GenVoltage")
        return freq > 0 and (voltage is None or voltage >= GEN_VOLTAGE_PRESENT)

    @property
    def generator_seen(self) -> bool:
        """The generator runs now or produced energy today.

        GenDailyRunTime is deliberately not used: it showed ~13 h on a day the
        owner says the generator did not run, so its meaning is unclear.
        """
        return self.generator_running or bool(self.num("DailyProductionGenerator"))


@dataclass
class BatteryEstimate:
    hours: float | None          # None when the battery is not draining
    soc: float
    reserve: float
    capacity_kwh: float
    capacity_source: str
    drain_kw: float
    drain_source: str = "нагрузка минус солнце"
    pv_covers_load: bool = False
    standby: bool = False  # draining, but less than STANDBY_DRAIN_W: no runtime figure


# Below this the battery only feeds the inverter itself (15 W seen with the grid on).
STANDBY_DRAIN_W = 50


def battery_capacity_kwh(snap: Snapshot, override_kwh: float | None = None) -> tuple[float, str] | None:
    if override_kwh:
        return override_kwh, "BATTERY_CAPACITY_KWH из .env"
    amp_hours = snap.num("BatteryRatedCapacity")
    volts = snap.num("BatteryVoltage")
    if amp_hours and volts:
        return amp_hours * volts / 1000, f"{amp_hours:.0f} А·ч × {_dec(volts)} В"
    return None


def estimate_battery(snap: Snapshot, reserve_percent: float,
                     capacity_override_kwh: float | None = None) -> BatteryEstimate | None:
    """Rough runtime: (SOC − reserve) × capacity ÷ drain. None if data is missing.

    Drain is the measured battery discharge power when the battery is
    discharging (it includes the inverter's own losses, ~110 W more than the
    house load in real data); otherwise load − PV.
    """
    soc, load = snap.battery_soc, snap.load_power
    capacity = battery_capacity_kwh(snap, capacity_override_kwh)
    if soc is None or capacity is None:
        return None
    flow = snap.battery_flow
    if flow is not None and flow[0] == "discharge" and flow[1] > 0:
        drain_kw, source = flow[1] / 1000, "разряд батареи сейчас"
    elif load is not None:
        drain_kw, source = (load - (snap.pv_power or 0.0)) / 1000, "нагрузка минус солнце"
    else:
        return None
    est = BatteryEstimate(hours=None, soc=soc, reserve=reserve_percent, capacity_kwh=capacity[0],
                          capacity_source=capacity[1], drain_kw=drain_kw, drain_source=source)
    if drain_kw <= 0:
        est.pv_covers_load = True
        return est
    if drain_kw * 1000 < STANDBY_DRAIN_W:
        est.standby = True
        return est
    usable_kwh = max(0.0, soc - reserve_percent) / 100 * capacity[0]
    est.hours = usable_kwh / drain_kw
    return est


# ----- formatting --------------------------------------------------------

def _dec(value: float, digits: int = 1) -> str:
    return f"{value:.{digits}f}".replace(".", ",")


def fmt_w(value: float | None) -> str:
    if value is None:
        return "нет данных"
    if abs(value) >= 1000:
        return f"{_dec(value / 1000, 2)} кВт"
    return f"{value:.0f} Вт"


def fmt_kwh(value: float | None) -> str:
    return "нет данных" if value is None else f"{_dec(value)} кВт·ч"


def fmt_duration(seconds: float) -> str:
    minutes = int(round(seconds / 60))
    if minutes < 60:
        return f"{minutes} мин"
    hours, minutes = divmod(minutes, 60)
    if hours < 48:
        return f"{hours} ч {minutes:02d} мин"
    return f"{hours // 24} д {hours % 24} ч"


def fmt_clock(ts: float) -> str:
    return datetime.fromtimestamp(ts).strftime("%H:%M")


def fmt_age(snap: Snapshot) -> str:
    if snap.data_time is None:
        return "Время данных неизвестно"
    when = datetime.fromtimestamp(snap.data_time)
    stamp = when.strftime("%H:%M") if when.date() == datetime.fromtimestamp(snap.now).date() \
        else when.strftime("%d.%m %H:%M")
    return f"Данные от {stamp} ({fmt_duration(snap.age_seconds or 0)} назад)"


def grid_line(snap: Snapshot) -> str:
    state = snap.grid_on
    relay = snap.grid_relay
    if state is None:
        return "Сеть (вход GRID): нет данных"
    if state is False:
        return f"Сеть (вход GRID): нет (реле: {relay})"
    return f"Сеть (вход GRID): есть, {fmt_w(snap.grid_power)} (реле: {relay})"


def battery_lines(snap: Snapshot, reserve_percent: float, capacity_override_kwh: float | None) -> list[str]:
    soc = snap.battery_soc
    flow = snap.battery_flow
    head = f"Батарея: {'нет данных' if soc is None else f'{soc:.0f}%'}"
    if flow is not None:
        kind, watts = flow
        head += {"discharge": f", разряжается {fmt_w(watts)}",
                 "charge": f", заряжается {fmt_w(watts)}",
                 "idle": ", без нагрузки"}[kind]
    lines = [head]
    est = estimate_battery(snap, reserve_percent, capacity_override_kwh)
    if est is None:
        lines.append("  Оценку времени не посчитать: не хватает данных")
    elif flow is not None and flow[0] == "charge":
        lines.append("  Батарея заряжается, время разряда не считается")
    elif est.standby:
        lines.append("  Батарея почти не расходуется, время разряда не считается")
    elif est.pv_covers_load:
        if (snap.pv_power or 0) > 0:
            lines.append("  Солнце сейчас покрывает нагрузку, батарея не тратится")
        elif snap.grid_on:
            lines.append("  Дом питается от сети, батарея не тратится")
        else:
            lines.append("  Нагрузки нет, батарея не тратится")
    else:
        lines.append(f"  Хватит примерно на {fmt_duration(est.hours * 3600)}")
        lines.append(
            f"  (примерно: ({est.soc:.0f}% − {est.reserve:.0f}% резерв) × {_dec(est.capacity_kwh)} кВт·ч"
            f" [{est.capacity_source}] ÷ {_dec(est.drain_kw, 2)} кВт ({est.drain_source});"
            f" при неизменной нагрузке)"
        )
    return lines


def format_status(snap: Snapshot, *, reserve_percent: float, capacity_override_kwh: float | None = None,
                  stale_minutes: float = 20) -> str:
    if not snap.has_data:
        return "Данных пока нет. Сборщик ещё не получил ни одного показания."
    lines = [
        f"Солнце: {fmt_w(snap.pv_power)}",
        ("Потребление дома: не видно, пока есть сеть (инвертор видит дом только при отключении света)"
         if snap.load_hidden_by_grid else f"Потребление дома: {fmt_w(snap.load_power)}"),
        *battery_lines(snap, reserve_percent, capacity_override_kwh),
        grid_line(snap),
    ]
    if snap.generator_running:
        lines.append(f"Генератор: работает, {_dec(snap.num('GenVoltage') or 0, 0)} В, "
                     f"{_dec(snap.num('GeneratorFrequency') or 0)} Гц")
    lines.append(f"Солнце за сегодня: {fmt_kwh(snap.num('PVDailyPowerGenerationActive'))}")
    lines.append(fmt_age(snap))
    if snap.age_seconds is not None and snap.age_seconds > stale_minutes * 60:
        lines.append("Внимание: данные устарели. Возможно, на станции нет интернета.")
    return "\n".join(lines)


def start_of_day(ts: float) -> float:
    return datetime.fromtimestamp(ts).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()


def _pct(value: float) -> str:
    """Whole percent, halves rounded up (as Math.round in the Worker)."""
    return f"{math.floor(value + 0.5)}%"


def load_day_energy(snap: Snapshot, storage: Storage, midnight: float,
                    capacity_override_kwh: float | None = None) -> DayEnergy | None:
    """Today's figures from our own readings; None on any error (the text then falls back)."""
    try:
        rows = storage.energy_points_since(midnight - max(BASELINE_TOLERANCE_S, MAX_GAP_S))
        points = [EnergyPoint(t=float(r["t"]), soc=r["soc"], grid_w=r["grid_w"], charge_total=r["charge_total"],
                              discharge_total=r["discharge_total"]) for r in rows if r["t"] is not None]
        capacity = battery_capacity_kwh(snap, capacity_override_kwh)
        return compute_day_energy(points, midnight, None if capacity is None else capacity[0])
    except Exception as exc:  # the command must still answer
        log.error("day energy failed: %s", exc)
        return None


def energy_lines(snap: Snapshot, e: DayEnergy) -> list[str]:
    """Grid and battery lines of /today from our own readings (energy.py)."""
    n = snap.num
    lines: list[str] = []
    if e.grid_in is not None:
        lines.append(f"Из сети: ≈{fmt_kwh(e.grid_in)}, в сеть: {fmt_kwh(n('DailyGridFeedIn'))}")
        lines.append("  (из сети: примерно, по мощности сети между замерами; "
                     "только то, что взял инвертор, а не весь дом)")
        if not e.grid_from_midnight and e.grid_from is not None:
            lines.append(f"  Сеть считается с {fmt_clock(e.grid_from)}: раньше замеров нет")
    else:
        lines.append(f"Из сети: нет данных (мало замеров), в сеть: {fmt_kwh(n('DailyGridFeedIn'))}")
    if e.gaps:
        shown = ", ".join(f"{fmt_clock(a)}–{fmt_clock(b)}" for a, b in e.gaps[:3])
        more = f" и ещё {len(e.gaps) - 3}" if len(e.gaps) > 3 else ""
        lines.append(f"  Пропуски в замерах, не учтены: {shown}{more}")

    if e.charged is not None and e.discharged is not None and e.baseline_at is not None:
        lines.append(f"Батарея: заряжено {fmt_kwh(e.charged)}, отдано {fmt_kwh(e.discharged)}")
        if not e.baseline_at_midnight:
            lines.append(f"  (по общим счётчикам инвертора с {fmt_clock(e.baseline_at)}: замера около полуночи нет)")
    else:
        lines.append(f"Батарея: заряжено {fmt_kwh(n('DailyChargingEnergy'))}, "
                     f"отдано {fmt_kwh(n('DailyDischargingEnergy'))}")
        lines.append("  (дневные счётчики инвертора: зарядку от сети они не видят)")

    b = e.balance
    if b is not None:
        path = f"{_pct(b.soc_start)} → {_pct(b.soc_end)}"
        if b.ok:
            lines.append(f"Баланс батареи сходится: {path}, по счётчикам ≈{_pct(b.expected)} "
                         f"(допуск ±{_pct(b.tolerance)} на потери)")
        else:
            lines.append(f"Внимание: баланс батареи не сходится: {path}, а по счётчикам должно быть "
                         f"≈{_pct(b.expected)} (допуск ±{_pct(b.tolerance)}). "
                         f"Цифры «заряжено/отдано» могут быть неточными.")
    return lines


def format_today(snap: Snapshot, storage: Storage, *, capacity_override_kwh: float | None = None) -> str:
    if not snap.points:
        return "Данных инвертора пока нет."
    n = snap.num
    lines = ["Сегодня (счётчики инвертора):",
             f"Солнце: {fmt_kwh(n('PVDailyPowerGenerationActive'))}",
             f"Потребление дома: {fmt_kwh(n('DailyConsumption'))} "
             f"(инвертор считает его только во время отключений света)"]
    energy = load_day_energy(snap, storage, start_of_day(snap.now), capacity_override_kwh)
    if energy is not None:
        lines.extend(energy_lines(snap, energy))
    else:
        lines.append(f"Из сети: {fmt_kwh(n('DailyEnergyPurchased'))}, в сеть: {fmt_kwh(n('DailyGridFeedIn'))}")
        lines.append(f"Батарея: заряжено {fmt_kwh(n('DailyChargingEnergy'))}, "
                     f"отдано {fmt_kwh(n('DailyDischargingEnergy'))}")
    if snap.generator_seen:
        lines.append(f"Генератор: {fmt_kwh(n('DailyProductionGenerator'))}")
    if n("GenDailyRunTime"):
        lines.append(f"Счётчик инвертора GenDailyRunTime: {_dec(n('GenDailyRunTime'))} ч "
                     f"(значение неясно, не обязательно работа генератора)")
    stats = storage.station_stats_since(start_of_day(snap.now))
    if stats["n"]:
        lines.append(f"По нашим замерам ({stats['n']} шт.): заряд батареи от {stats['soc_min']:.0f}% "
                     f"до {stats['soc_max']:.0f}%, пик солнца {fmt_w(stats['pv_peak'])}")
    if snap.device_time is not None and start_of_day(snap.device_time) < start_of_day(snap.now):
        lines.append(f"Внимание: последние данные инвертора за {datetime.fromtimestamp(snap.device_time):%d.%m}, "
                     f"счётчики могут относиться ко вчерашнему дню.")
    lines.append(fmt_age(snap))
    return "\n".join(lines)
