/**
 * Today's battery and grid energy, worked out from our own readings
 * (port of src/solar_monitor/energy.py).
 *
 * Why not the inverter's daily counters: on this system DailyChargingEnergy
 * misses charging from the grid (it always equals the PV figure) and
 * DailyEnergyPurchased stays at 0 while the grid charges the battery at
 * 3.7 kW. The lifetime counters TotalChargeEnergy / TotalDischargeEnergy do
 * count everything, so "today" = lifetime counter now − at local midnight.
 * Grid import has no usable counter, so it is integrated from TotalGridPower
 * between readings: an estimate, and only what the inverter took, not the
 * whole house (the house is fed from the grid past the inverter).
 */
import { batteryCapacityKwh, type Snapshot } from "./status";
import { dayEnergyPoints } from "./store";

/** One reading, reduced to what the energy figures need. */
export interface EnergyPoint {
  t: number; // unix seconds, when the inverter measured
  soc: number | null;
  gridW: number | null; // + = taken from the grid
  chargeTotal: number | null; // TotalChargeEnergy, kWh
  dischargeTotal: number | null; // TotalDischargeEnergy, kWh
}

/** A reading this close to midnight counts as "at midnight" (two polls of 5 min). */
export const BASELINE_TOLERANCE_S = 600;
/** Longer intervals between readings are reported as gaps, not filled in. */
export const MAX_GAP_S = 900;
/** Balance check: allowed difference in SOC points = base + share of the day's throughput. */
export const BALANCE_BASE_PCT = 8;
export const BALANCE_LOSS_SHARE = 0.1;

export interface BalanceCheck {
  socStart: number;
  socEnd: number;
  expected: number; // SOC the counters predict, clamped to 0..100
  diff: number; // socEnd − expected, SOC points
  tolerance: number; // SOC points
  ok: boolean;
}

export interface DayEnergy {
  /** Reading the counters start from; null if no reading carries the lifetime counters. */
  baselineAt: number | null;
  /** false: no reading near midnight, the figures start at baselineAt. */
  baselineAtMidnight: boolean;
  charged: number | null; // kWh
  discharged: number | null; // kWh
  gridIn: number | null; // kWh, estimate
  gridFrom: number | null; // first moment the grid estimate covers
  gridFromMidnight: boolean;
  gaps: { from: number; to: number }[]; // intervals left out of the grid estimate
  balance: BalanceCheck | null;
}

const hasTotals = (p: EnergyPoint): boolean => p.chargeTotal !== null && p.dischargeTotal !== null;

/** Counter difference; a negative one means a reset or a new inverter, so no figure. */
function delta(end: number | null, start: number | null): number | null {
  if (end === null || start === null) return null;
  const d = end - start;
  return d < 0 ? null : Math.round(d * 1000) / 1000;
}

/** Pick the counter reading closest to midnight; before midnight only within the tolerance. */
function pickBaseline(points: EnergyPoint[], midnight: number): EnergyPoint | null {
  let best: EnergyPoint | null = null;
  for (const p of points) {
    if (!hasTotals(p) || p.t < midnight - BASELINE_TOLERANCE_S) continue;
    if (best === null || Math.abs(p.t - midnight) < Math.abs(best.t - midnight)) best = p;
  }
  return best;
}

export function computeDayEnergy(input: EnergyPoint[], midnight: number, capacityKwh: number | null): DayEnergy {
  const points = [...input].sort((a, b) => a.t - b.t);
  const out: DayEnergy = {
    baselineAt: null, baselineAtMidnight: false, charged: null, discharged: null,
    gridIn: null, gridFrom: null, gridFromMidnight: false, gaps: [], balance: null,
  };

  const base = pickBaseline(points, midnight);
  const end = [...points].reverse().find(hasTotals) ?? null;
  if (base && end && end.t >= base.t) {
    out.baselineAt = base.t;
    out.baselineAtMidnight = Math.abs(base.t - midnight) <= BASELINE_TOLERANCE_S;
    out.charged = delta(end.chargeTotal, base.chargeTotal);
    out.discharged = delta(end.dischargeTotal, base.dischargeTotal);
    out.balance = balance(base.soc, end.soc, out.charged, out.discharged, capacityKwh);
  }

  // Grid: trapezoids between neighbouring readings, clipped at midnight; long gaps are skipped.
  const grid = points.filter((p) => p.gridW !== null && p.t > midnight - MAX_GAP_S);
  let kwh = 0;
  let covered = false;
  for (let i = 1; i < grid.length; i++) {
    const a = grid[i - 1]!;
    const b = grid[i]!;
    const from = Math.max(a.t, midnight);
    if (b.t <= from) continue;
    if (b.t - a.t > MAX_GAP_S) {
      out.gaps.push({ from, to: b.t });
      continue;
    }
    if (out.gridFrom === null) out.gridFrom = from;
    covered = true;
    kwh += ((Math.max(a.gridW!, 0) + Math.max(b.gridW!, 0)) / 2) * (b.t - from) / 3_600_000;
  }
  if (covered) {
    out.gridIn = Math.round(kwh * 1000) / 1000;
    out.gridFromMidnight = out.gridFrom! - midnight <= BASELINE_TOLERANCE_S;
  }
  return out;
}

/**
 * SOC at the start + (charged − discharged) / capacity should land near the SOC now.
 * Conversion losses and the BMS's own SOC estimate make it drift, so the
 * allowed difference grows with the energy moved today.
 */
export function balance(
  socStart: number | null, socEnd: number | null, charged: number | null, discharged: number | null,
  capacityKwh: number | null,
): BalanceCheck | null {
  if (socStart === null || socEnd === null || charged === null || discharged === null || !capacityKwh) return null;
  const expected = Math.min(100, Math.max(0, socStart + ((charged - discharged) / capacityKwh) * 100));
  const tolerance = BALANCE_BASE_PCT + BALANCE_LOSS_SHARE * ((charged + discharged) / capacityKwh) * 100;
  const diff = socEnd - expected;
  return { socStart, socEnd, expected, diff, tolerance, ok: Math.abs(diff) <= tolerance };
}

/**
 * Today's figures for /today and the daily summary. Any failure returns null,
 * and the text falls back to the inverter's daily counters as before.
 */
export async function loadDayEnergy(
  db: D1Database, snap: Snapshot, midnight: number, capacityOverrideKwh?: number | null,
): Promise<DayEnergy | null> {
  try {
    const points = await dayEnergyPoints(db, midnight - Math.max(BASELINE_TOLERANCE_S, MAX_GAP_S));
    return computeDayEnergy(points, midnight, batteryCapacityKwh(snap, capacityOverrideKwh)?.[0] ?? null);
  } catch (err) {
    console.error("day energy failed:", err instanceof Error ? err.message : String(err));
    return null;
  }
}
