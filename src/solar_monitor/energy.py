"""Today's battery and grid energy, worked out from our own readings.

The Worker has the same logic in worker/src/energy.ts.

Why not the inverter's daily counters: on this system DailyChargingEnergy
misses charging from the grid (it always equals the PV figure) and
DailyEnergyPurchased stays at 0 while the grid charges the battery at
3.7 kW. The lifetime counters TotalChargeEnergy / TotalDischargeEnergy do
count everything, so "today" = lifetime counter now - at local midnight.
Grid import has no usable counter, so it is integrated from TotalGridPower
between readings: an estimate, and only what the inverter took, not the
whole house (the house is fed from the grid past the inverter).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Iterable

# A reading this close to midnight counts as "at midnight" (two polls of 5 min).
BASELINE_TOLERANCE_S = 600
# Longer intervals between readings are reported as gaps, not filled in.
MAX_GAP_S = 900
# Balance check: allowed difference in SOC points = base + share of the day's throughput.
BALANCE_BASE_PCT = 8.0
BALANCE_LOSS_SHARE = 0.1


@dataclass(frozen=True)
class EnergyPoint:
    t: float                         # unix seconds, when the inverter measured
    soc: float | None
    grid_w: float | None             # + = taken from the grid
    charge_total: float | None       # TotalChargeEnergy, kWh
    discharge_total: float | None    # TotalDischargeEnergy, kWh

    @property
    def has_totals(self) -> bool:
        return self.charge_total is not None and self.discharge_total is not None


@dataclass
class BalanceCheck:
    soc_start: float
    soc_end: float
    expected: float     # SOC the counters predict, clamped to 0..100
    diff: float         # soc_end - expected, SOC points
    tolerance: float    # SOC points
    ok: bool


@dataclass
class DayEnergy:
    baseline_at: float | None = None       # reading the counters start from
    baseline_at_midnight: bool = False     # False: no reading near midnight
    charged: float | None = None           # kWh
    discharged: float | None = None        # kWh
    grid_in: float | None = None           # kWh, estimate
    grid_from: float | None = None         # first moment the grid estimate covers
    grid_from_midnight: bool = False
    gaps: list[tuple[float, float]] = field(default_factory=list)  # left out of the grid estimate
    balance: BalanceCheck | None = None


def _delta(end: float | None, start: float | None) -> float | None:
    """Counter difference; a negative one means a reset or a new inverter, so no figure."""
    if end is None or start is None:
        return None
    d = end - start
    return None if d < 0 else round(d, 3)


def _baseline(points: list[EnergyPoint], midnight: float) -> EnergyPoint | None:
    """The counter reading closest to midnight; before midnight only within the tolerance."""
    best = None
    for p in points:
        if not p.has_totals or p.t < midnight - BASELINE_TOLERANCE_S:
            continue
        if best is None or abs(p.t - midnight) < abs(best.t - midnight):
            best = p
    return best


def balance(soc_start: float | None, soc_end: float | None, charged: float | None, discharged: float | None,
            capacity_kwh: float | None) -> BalanceCheck | None:
    """SOC at the start + (charged - discharged) / capacity should land near the SOC now.

    Conversion losses and the BMS's own SOC estimate make it drift, so the
    allowed difference grows with the energy moved today.
    """
    if None in (soc_start, soc_end, charged, discharged) or not capacity_kwh:
        return None
    expected = min(100.0, max(0.0, soc_start + (charged - discharged) / capacity_kwh * 100))
    tolerance = BALANCE_BASE_PCT + BALANCE_LOSS_SHARE * (charged + discharged) / capacity_kwh * 100
    diff = soc_end - expected
    return BalanceCheck(soc_start, soc_end, expected, diff, tolerance, abs(diff) <= tolerance)


def compute_day_energy(points: Iterable[EnergyPoint], midnight: float, capacity_kwh: float | None) -> DayEnergy:
    pts = sorted(points, key=lambda p: p.t)
    out = DayEnergy()

    base = _baseline(pts, midnight)
    end = next((p for p in reversed(pts) if p.has_totals), None)
    if base is not None and end is not None and end.t >= base.t:
        out.baseline_at = base.t
        out.baseline_at_midnight = abs(base.t - midnight) <= BASELINE_TOLERANCE_S
        out.charged = _delta(end.charge_total, base.charge_total)
        out.discharged = _delta(end.discharge_total, base.discharge_total)
        out.balance = balance(base.soc, end.soc, out.charged, out.discharged, capacity_kwh)

    # Grid: trapezoids between neighbouring readings, clipped at midnight; long gaps are skipped.
    grid = [p for p in pts if p.grid_w is not None and p.t > midnight - MAX_GAP_S]
    kwh, covered = 0.0, False
    for a, b in zip(grid, grid[1:]):
        start = max(a.t, midnight)
        if b.t <= start:
            continue
        if b.t - a.t > MAX_GAP_S:
            out.gaps.append((start, b.t))
            continue
        if out.grid_from is None:
            out.grid_from = start
        covered = True
        kwh += (max(a.grid_w, 0.0) + max(b.grid_w, 0.0)) / 2 * (b.t - start) / 3_600_000
    if covered:
        out.grid_in = round(kwh, 3)
        out.grid_from_midnight = out.grid_from - midnight <= BASELINE_TOLERANCE_S
    return out
