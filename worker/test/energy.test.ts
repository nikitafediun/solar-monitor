import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { balance, computeDayEnergy, loadDayEnergy, type EnergyPoint } from "../src/energy";
import { buildReading } from "../src/parse";
import { formatToday, Snapshot, type Reading } from "../src/status";
import { dayEnergyPoints, insertReadingStatement } from "../src/store";
import day from "../../tests/fixtures/energy_day.json";
import { clone, fixtures, freshDb } from "./helpers";

const TZ = "Europe/Kyiv";
const MIDNIGHT = Date.UTC(2026, 11, 7, 22, 0) / 1000; // 2026-12-08 00:00 in Kyiv
const AT_21 = MIDNIGHT + 21 * 3600;
const CAPACITY = 10; // kWh

/** The real day of 2026-12-08 from tests/fixtures/energy_day.json. */
const dec8: EnergyPoint[] = (day.rows as number[][]).map(([t, soc, g, ch, dis]) => ({
  t: MIDNIGHT + t!, soc: soc!, gridW: g!, chargeTotal: ch!, dischargeTotal: dis!,
}));

type Point = { key: string; value: unknown };
/** A reading as at 21:00 that day: the inverter's own daily counters were wrong. */
function readingAt21(): Reading {
  const item = clone(fixtures.deviceLatest.deviceDataList[0]!) as { dataList: Point[]; collectionTime: number };
  const values: Record<string, string> = {
    DailyChargingEnergy: "0.10", DailyDischargingEnergy: "4.00", DailyEnergyPurchased: "0.00",
    PVDailyPowerGenerationActive: "0.10", GenDailyRunTime: "7.90", SOC: "95",
  };
  for (const p of item.dataList) if (p.key in values) p.value = values[p.key];
  item.collectionTime = AT_21;
  return buildReading(100001, { ...clone(fixtures.stationLatest), lastUpdateTime: AT_21 }, item, AT_21) as unknown as Reading;
}
const snapAt21 = () => new Snapshot(readingAt21(), AT_21 + 60, TZ);

describe("computeDayEnergy on the real day of 8 December", () => {
  const e = computeDayEnergy(dec8, MIDNIGHT, CAPACITY);

  it("counts charging from the grid via the lifetime counters", () => {
    expect(e.baselineAt).toBe(MIDNIGHT + 3); // the 00:00 reading
    expect(e.baselineAtMidnight).toBe(true);
    expect(e.charged).toBeCloseTo(6.5, 3); // 1285.0 − 1278.5, the inverter's daily counter said 0.1
    expect(e.discharged).toBeCloseTo(4.0, 3); // 859.8 − 855.8, same as the daily counter
  });

  it("estimates the grid import from the power between readings", () => {
    expect(e.gridIn).toBeGreaterThan(6.8);
    expect(e.gridIn).toBeLessThan(7.2); // the inverter's DailyEnergyPurchased said 0.0
    expect(e.gridFrom).toBe(MIDNIGHT);
    expect(e.gridFromMidnight).toBe(true);
    expect(e.gaps).toEqual([]);
  });

  it("finds the battery balance in order", () => {
    // 75% + (6.5 − 4.0) / 10 kWh = 100%, really 95%: within the allowance for losses
    expect(e.balance).toMatchObject({ socStart: 75, socEnd: 95, expected: 100, ok: true });
    expect(e.balance!.tolerance).toBeCloseTo(18.5, 3);
  });
});

describe("computeDayEnergy edge cases", () => {
  it("says from when it counts when there is no reading near midnight", () => {
    const late = dec8.filter((p) => p.t >= MIDNIGHT + 3 * 3600);
    const e = computeDayEnergy(late, MIDNIGHT, CAPACITY);
    expect(e.baselineAtMidnight).toBe(false);
    expect(e.baselineAt).toBe(late[0]!.t);
    expect(e.gridFromMidnight).toBe(false);
    expect(e.gridFrom).toBe(late[0]!.t);
  });

  it("does not count a reading long before midnight as the start", () => {
    const e = computeDayEnergy([{ t: MIDNIGHT - 3600, soc: 50, gridW: 0, chargeTotal: 1, dischargeTotal: 1 }], MIDNIGHT, CAPACITY);
    expect(e.baselineAt).toBeNull();
    expect(e.charged).toBeNull();
  });

  it("reports long gaps instead of filling them in", () => {
    const holey = dec8.filter((p) => p.t < MIDNIGHT + 3600 || p.t > MIDNIGHT + 3 * 3600);
    const e = computeDayEnergy(holey, MIDNIGHT, CAPACITY);
    expect(e.gaps).toHaveLength(1);
    expect(e.gaps[0]!.from).toBeLessThan(MIDNIGHT + 3600);
    expect(e.gaps[0]!.to).toBeGreaterThan(MIDNIGHT + 3 * 3600);
    expect(e.gridIn!).toBeLessThan(computeDayEnergy(dec8, MIDNIGHT, CAPACITY).gridIn!);
    expect(e.charged).toBeCloseTo(6.5, 3); // counters do not care about gaps
  });

  it("ignores power sent to the grid and readings without grid power", () => {
    const pts: EnergyPoint[] = [
      { t: MIDNIGHT, soc: 50, gridW: 1000, chargeTotal: null, dischargeTotal: null },
      { t: MIDNIGHT + 300, soc: 50, gridW: null, chargeTotal: null, dischargeTotal: null },
      { t: MIDNIGHT + 600, soc: 50, gridW: 1000, chargeTotal: null, dischargeTotal: null },
      { t: MIDNIGHT + 900, soc: 50, gridW: -5000, chargeTotal: null, dischargeTotal: null },
    ];
    // 1 kW for 10 min = 0.1667 kWh, then (1000 + 0) / 2 for 5 min = 0.0417 kWh
    expect(computeDayEnergy(pts, MIDNIGHT, CAPACITY).gridIn).toBeCloseTo(0.208, 3);
  });

  it("gives no figure when a counter went backwards (reset or new inverter)", () => {
    const pts: EnergyPoint[] = [
      { t: MIDNIGHT, soc: 50, gridW: 0, chargeTotal: 100, dischargeTotal: 50 },
      { t: MIDNIGHT + 300, soc: 50, gridW: 0, chargeTotal: 3, dischargeTotal: 51 },
    ];
    const e = computeDayEnergy(pts, MIDNIGHT, CAPACITY);
    expect(e.charged).toBeNull();
    expect(e.discharged).toBeCloseTo(1, 3);
    expect(e.balance).toBeNull();
  });

  it("gives nothing without data", () => {
    const e = computeDayEnergy([], MIDNIGHT, CAPACITY);
    expect(e).toMatchObject({ charged: null, discharged: null, gridIn: null, gaps: [], balance: null });
  });
});

describe("balance", () => {
  it("flags the wrong daily counter of that day", () => {
    // with "charged 0.1" the battery would have ended at 36%, not 95%
    const b = balance(75, 95, 0.1, 4.0, CAPACITY)!;
    expect(b.ok).toBe(false);
    expect(Math.round(b.expected)).toBe(36);
  });

  it("allows small drift on a quiet day", () => {
    expect(balance(95, 90, 0.2, 0.3, CAPACITY)!.ok).toBe(true);
  });

  it("is skipped without a capacity", () => {
    expect(balance(75, 95, 6.5, 4.0, null)).toBeNull();
  });
});

describe("formatToday with our own energy figures", () => {
  it("shows the 8 December summary as it should have been", () => {
    const text = formatToday(snapAt21(), { n: 253, socMin: 59, socMax: 96, pvPeak: 0 }, computeDayEnergy(dec8, MIDNIGHT, CAPACITY));
    expect(text).toContain("Батарея: заряжено 6,5 кВт·ч, отдано 4,0 кВт·ч");
    expect(text).toContain("Из сети: ≈7,0 кВт·ч, в сеть: 0,0 кВт·ч");
    expect(text).toContain("только то, что взял инвертор, а не весь дом");
    expect(text).toContain("Баланс батареи сходится: 75% → 95%, по счётчикам ≈100% (допуск ±19% на потери)");
    expect(text).toContain("Счётчик инвертора GenDailyRunTime: 7,9 ч"); // left as it was
    expect(text).not.toContain("заряжено 0,1");
    expect(text).not.toContain("Пропуски");
    expect(text).not.toContain("замера около полуночи нет");
  });

  it("names the start time, the gaps and a failed balance", () => {
    const holey = dec8.filter((p) => p.t >= MIDNIGHT + 3 * 3600 && (p.t < MIDNIGHT + 10 * 3600 || p.t > MIDNIGHT + 12 * 3600));
    const e = computeDayEnergy(holey, MIDNIGHT, CAPACITY);
    e.balance = balance(75, 95, 0.1, 4.0, CAPACITY);
    const text = formatToday(snapAt21(), null, e);
    expect(text).toMatch(/по общим счётчикам инвертора с 03:0\d: замера около полуночи нет/);
    expect(text).toMatch(/Сеть считается с 03:0\d: раньше замеров нет/);
    expect(text).toMatch(/Пропуски в замерах, не учтены: 09:5\d–12:0\d/);
    expect(text).toContain("Внимание: баланс батареи не сходится: 75% → 95%, а по счётчикам должно быть ≈36%");
  });

  it("falls back to the inverter's daily counters, with a warning, when the lifetime ones are missing", () => {
    const e = computeDayEnergy(dec8.map((p) => ({ ...p, chargeTotal: null, dischargeTotal: null })), MIDNIGHT, CAPACITY);
    const text = formatToday(snapAt21(), null, e);
    expect(text).toContain("Батарея: заряжено 0,1 кВт·ч, отдано 4,0 кВт·ч");
    expect(text).toContain("зарядку от сети они не видят");
    expect(text).not.toContain("Баланс");
  });

  it("keeps the old text when the figures could not be loaded", () => {
    const text = formatToday(snapAt21(), null, null);
    expect(text).toContain("Из сети: 0,0 кВт·ч, в сеть: 0,0 кВт·ч");
    expect(text).toContain("Батарея: заряжено 0,1 кВт·ч, отдано 4,0 кВт·ч");
  });
});

describe("D1", () => {
  it("stores the lifetime counters and reads them back for today", async () => {
    const db = await freshDb();
    const r = buildReading(100001, fixtures.stationLatest, fixtures.deviceLatest.deviceDataList[0]!, AT_21);
    expect(r["battery_charge_total_kwh"]).toBe(1273.5);
    expect(r["battery_discharge_total_kwh"]).toBe(853.7);
    await insertReadingStatement(db, r).run();
    const pts = await dayEnergyPoints(db, 0);
    expect(pts).toEqual([{ t: r["device_time"], soc: 52, gridW: 0, chargeTotal: 1273.5, dischargeTotal: 853.7 }]);
  });

  it("migration 0004 fills the counters from the stored raw JSON", async () => {
    const db = await freshDb();
    const r = buildReading(100001, fixtures.stationLatest, fixtures.deviceLatest.deviceDataList[0]!, AT_21);
    await insertReadingStatement(db, { ...r, battery_charge_total_kwh: null, battery_discharge_total_kwh: null }).run();
    const migration = (env.TEST_MIGRATIONS as { name: string; queries: string[] }[]).find((m) => m.name.startsWith("0004"))!;
    const backfill = migration.queries.find((q) => q.includes("UPDATE readings"))!;
    await db.prepare(backfill).run();
    const row = await db.prepare("SELECT battery_charge_total_kwh AS c, battery_discharge_total_kwh AS d FROM readings").first();
    expect(row).toEqual({ c: 1273.5, d: 853.7 });
  });

  it("returns null instead of failing the command when the query fails", async () => {
    const broken = { prepare: () => { throw new Error("no such column"); } } as unknown as D1Database;
    expect(await loadDayEnergy(broken, snapAt21(), MIDNIGHT)).toBeNull();
  });
});
