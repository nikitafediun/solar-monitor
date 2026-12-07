import { describe, expect, it } from "vitest";
import { buildReading } from "../src/parse";
import {
  estimateBattery, fmtDuration, formatStatus, formatToday, Snapshot, startOfLocalDay, type Reading,
} from "../src/status";
import { dayStats, insertReadingStatement, latestReading } from "../src/store";
import { clone, fixtures, freshDb } from "./helpers";

const STATION_TIME = 1796666898; // lastUpdateTime in the fixture
const NOW = STATION_TIME + 120;
const TZ = "Europe/Kyiv";
const opts = { reservePercent: 20, staleMinutes: 20 };

type Point = { key: string; value: unknown };
function device(overrides: Record<string, unknown> = {}) {
  const item = clone(fixtures.deviceLatest.deviceDataList[0]!) as { dataList: Point[] };
  for (const p of item.dataList) if (p.key in overrides) p.value = overrides[p.key];
  return item;
}

function reading(station: Record<string, unknown> = {}, dev: Record<string, unknown> = {}): Reading {
  return buildReading(100001, { ...clone(fixtures.stationLatest), ...station }, device(dev), NOW) as unknown as Reading;
}
const snap = (r = reading(), now = NOW) => new Snapshot(r, now, TZ);

describe("Snapshot", () => {
  it("reads the real fields", () => {
    const s = snap();
    expect(s.batterySoc).toBe(52);
    expect(s.loadPower).toBe(704);
    expect(s.pvPower).toBe(0);
    expect(s.gridRelay).toBe("Break");
    expect(s.gridOn).toBe(false);
    expect(s.batteryFlow).toEqual({ kind: "discharge", watts: 816 });
    expect(s.ageSeconds).toBe(120);
    expect(s.generatorRunning).toBe(false);
    expect(s.generatorSeen).toBe(false); // GenDailyRunTime alone does not count
  });

  it("treats any other relay value as grid on", () => {
    expect(snap(reading({}, { GridRelayStatus: "Pull-in" })).gridOn).toBe(true);
  });
});

describe("estimateBattery", () => {
  it("divides by the measured discharge", () => {
    const est = estimateBattery(snap(), 20)!;
    expect(est.capacityKwh).toBeCloseTo(10.354, 3);
    expect(est.drainSource).toBe("разряд батареи сейчас");
    expect(est.hours).toBeCloseTo((0.32 * 10.354) / 0.816, 5);
  });

  it("falls back to load minus PV, with a capacity override", () => {
    const r = reading({ generationPower: 204, dischargePower: null, batteryPower: null }, { BatteryPower: null });
    const est = estimateBattery(snap(r), 20, 10)!;
    expect(est.drainSource).toBe("нагрузка минус солнце");
    expect(est.hours).toBeCloseTo(3.2 / 0.5, 5);
  });

  it("says when the sun covers the load", () => {
    const r = reading({ generationPower: 3000, dischargePower: null, batteryPower: -2200 });
    const est = estimateBattery(snap(r), 20)!;
    expect(est.pvCoversLoad).toBe(true);
    expect(est.hours).toBeNull();
  });

  it("is zero below the reserve", () => {
    expect(estimateBattery(snap(reading({ batterySOC: 15 })), 20)!.hours).toBe(0);
  });
});

describe("formatStatus (same text as the Python bot)", () => {
  it("shows the current values", () => {
    const text = formatStatus(snap(), opts);
    expect(text).toContain("Солнце: 0 Вт");
    expect(text).toContain("Потребление дома: 704 Вт");
    expect(text).toContain("Батарея: 52%, разряжается 816 Вт");
    expect(text).toContain("Хватит примерно на 4 ч 04 мин");
    expect(text).toContain("(52% − 20% резерв) × 10,4 кВт·ч [200 А·ч × 51,8 В] ÷ 0,82 кВт (разряд батареи сейчас)");
    expect(text).toContain("Сеть (вход GRID): нет (реле: Break)");
    expect(text).toContain("Солнце за сегодня: 0,4 кВт·ч");
    expect(text).toContain("(2 мин назад)");
    expect(text).not.toContain("Генератор");
    expect(text).not.toContain("устарели");
  });

  it("shows a running generator", () => {
    const text = formatStatus(snap(reading({}, { GenVoltage: "231.0", GeneratorFrequency: "50.0" })), opts);
    expect(text).toContain("Генератор: работает, 231 В, 50,0 Гц");
  });

  it("warns about stale data", () => {
    expect(formatStatus(snap(reading(), STATION_TIME + 25 * 60), opts)).toContain("Возможно, на станции нет интернета");
  });

  it("handles no data", () => {
    expect(formatStatus(new Snapshot(null, NOW), opts)).toContain("Данных пока нет");
  });

  it("prints the data time in the house's time zone", () => {
    // 1796666898 = 2026-12-07 18:08:18 UTC = 20:08 in Kyiv (UTC+2 in winter)
    expect(formatStatus(snap(), opts)).toContain("Данные от 20:08");
  });
});

describe("formatToday", () => {
  it("shows the inverter's daily counters and our own stats", () => {
    const text = formatToday(snap(), { n: 3, socMin: 50, socMax: 60, pvPeak: 1500 });
    expect(text).toContain("Солнце: 0,4 кВт·ч");
    expect(text).toContain("Потребление дома: 4,8 кВт·ч");
    expect(text).toContain("Из сети: 0,0 кВт·ч, в сеть: 0,0 кВт·ч");
    expect(text).toContain("заряжено 0,4 кВт·ч, отдано 4,8 кВт·ч");
    expect(text).not.toContain("Генератор:");
    expect(text).toContain("Счётчик инвертора GenDailyRunTime: 12,8 ч (значение неясно, не обязательно работа генератора)");
    expect(text).toContain("заряд батареи от 50% до 60%, пик солнца 1,50 кВт");
  });

  it("shows the generator when it produced energy", () => {
    expect(formatToday(snap(reading({}, { DailyProductionGenerator: "3.20" })), null)).toContain("Генератор: 3,2 кВт·ч");
  });

  it("warns when the inverter data is from an earlier day", () => {
    expect(formatToday(snap(reading(), NOW + 86_400), null)).toContain("счётчики могут относиться ко вчерашнему дню");
  });
});

describe("time helpers", () => {
  it.each([[59, "1 мин"], [3600, "1 ч 00 мин"], [5 * 3600 + 7 * 60, "5 ч 07 мин"], [3 * 86400 + 7200, "3 д 2 ч"]])(
    "fmtDuration(%i) = %s",
    (sec, text) => expect(fmtDuration(sec)).toBe(text),
  );

  it("finds local midnight in Kyiv, not UTC", () => {
    // 2026-12-07 00:30 Kyiv = 2026-12-06 22:30 UTC
    const t = Date.UTC(2026, 11, 6, 22, 30) / 1000;
    expect(startOfLocalDay(t, TZ)).toBe(Date.UTC(2026, 11, 6, 22, 0) / 1000);
  });
});

describe("D1 reads", () => {
  it("returns the newest reading and the day's stats", async () => {
    const db = await freshDb();
    await insertReadingStatement(db, buildReading(100001, fixtures.stationLatest, device(), NOW)).run();
    await insertReadingStatement(db, buildReading(100001, { ...fixtures.stationLatest, lastUpdateTime: STATION_TIME + 300, batterySOC: 49 }, device(), NOW + 300)).run();
    const r = (await latestReading(db))!;
    expect(r.battery_soc).toBe(49);
    expect(await dayStats(db, startOfLocalDay(NOW, TZ))).toEqual({ n: 2, socMin: 49, socMax: 52, pvPeak: 0 });
  });
});

describe("real values seen on 2026-12-07 evening", () => {
  // grid charging the battery at night, induced voltage on the GEN input
  const r = reading(
    { chargePower: -3521, dischargePower: null, batteryPower: -3521, generationPower: 0, consumptionPower: 0, batterySOC: 57 },
    { GenVoltage: "103.2", GeneratorFrequency: "0", GridRelayStatus: "Pull-in" },
  );

  it("shows charging as a positive number and no generator", () => {
    const text = formatStatus(snap(r), opts);
    expect(text).toContain("Батарея: 57%, заряжается 3,52 кВт");
    expect(text).toContain("Батарея заряжается, время разряда не считается");
    expect(text).not.toContain("Солнце сейчас покрывает");
    expect(text).not.toContain("Генератор");
  });

  it("generator counts as running only with a frequency", () => {
    expect(snap(reading({}, { GenVoltage: "231", GeneratorFrequency: "50" })).generatorRunning).toBe(true);
    expect(snap(reading({}, { GenVoltage: "122.3", GeneratorFrequency: "0" })).generatorRunning).toBe(false);
  });

  it("no load and no sun: says so instead of 'sun covers the load'", () => {
    const idle = reading({ chargePower: null, dischargePower: null, batteryPower: 0, generationPower: 0, consumptionPower: 0 });
    expect(formatStatus(snap(idle), opts)).toContain("Нагрузки нет, батарея не тратится");
  });
});

describe("grid on: the inverter does not see the house (real values, 2026-12-07)", () => {
  const gridOn = { GridRelayStatus: "Pull-in", TotalConsumptionPower: "0", UPSLoadPower: "0" };

  it("does not claim the house uses 0 W", () => {
    const r = reading({ chargePower: null, dischargePower: null, batteryPower: 0, generationPower: 0, consumptionPower: 0 }, gridOn);
    const text = formatStatus(snap(r), opts);
    expect(text).toContain("Потребление дома: не видно, пока есть сеть");
    expect(text).not.toContain("Потребление дома: 0 Вт");
    expect(text).toContain("Дом питается от сети, батарея не тратится");
  });

  it("a 15 W trickle from the battery is standby, not '22 days left'", () => {
    const r = reading({ chargePower: null, dischargePower: 15, batteryPower: 15, generationPower: 0, consumptionPower: 0, batterySOC: 90 }, gridOn);
    const text = formatStatus(snap(r), opts);
    expect(text).toContain("Батарея почти не расходуется, время разряда не считается");
    expect(text).not.toContain("Хватит");
  });

  it("during an outage the load is shown as usual", () => {
    const r = reading({ consumptionPower: 704 }, { GridRelayStatus: "Break" });
    expect(formatStatus(snap(r), opts)).toContain("Потребление дома: 704 Вт");
  });
});
