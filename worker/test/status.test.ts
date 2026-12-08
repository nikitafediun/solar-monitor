import { describe, expect, it } from "vitest";
import { buildReading } from "../src/parse";
import {
  estimateBattery, fmtDate, fmtDuration, formatBattery, formatStatus, formatToday, Snapshot, startOfLocalDay, type Reading,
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
    expect(text.split("\n")).toEqual([
      "☀️ Солнце: сейчас 0 Вт, за сегодня 0,4 кВт·ч",
      "🏠 Дом: 704 Вт",
      "🔋 Батарея: 52%, разряжается 816 Вт",
      "   ⏳ хватит примерно на 4 ч 04 мин (до резерва 20%, при неизменной нагрузке)",
      "🔌 Сеть: ❌ нет (инвертор отключён от сети)",
      "ℹ️ Данные от 20:08 (2 мин назад)",
    ]);
    expect(text).not.toContain("Генератор");
    expect(text).not.toContain("устарели");
  });

  it("shows a running generator", () => {
    const text = formatStatus(snap(reading({}, { GenVoltage: "231.0", GeneratorFrequency: "50.0" })), opts);
    expect(text).toContain("🔧 Генератор: работает, 231 В, 50,0 Гц");
  });

  it("warns about stale data", () => {
    expect(formatStatus(snap(reading(), STATION_TIME + 25 * 60), opts)).toContain("⚠️ Данные устарели. Возможно, на станции нет интернета.");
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
  it("shows the inverter's counters, our own stats and a warning when our figures are missing", () => {
    const text = formatToday(snap(), { n: 3, socMin: 50, socMax: 60, pvPeak: 1500 });
    expect(text.split("\n")).toEqual([
      "📅 Сегодня, 7 декабря",
      "",
      "☀️ Солнце: 0,4 кВт·ч (пик 1,50 кВт)",
      "🔋 Батарея: сейчас 52% (за день 50–60%)",
      "   заряжено 0,4 · отдано 4,8 кВт·ч",
      "🔌 Из сети: нет данных · в сеть: 0,0",
      "🏠 Дом: 4,8 кВт·ч (видно только при отключениях)",
      "",
      "⚠️ Заряд и отдача из дневных счётчиков инвертора: зарядку от сети они не видят",
      "ℹ️ Данные от 20:08 (2 мин назад)",
    ]);
    expect(text).not.toContain("GenDailyRunTime"); // moved to the battery button
  });

  it("shows the generator when it produced energy", () => {
    expect(formatToday(snap(reading({}, { DailyProductionGenerator: "3.20" })), null)).toContain("🔧 Генератор: 3,2 кВт·ч");
  });

  it("warns when the inverter data is from an earlier day", () => {
    expect(formatToday(snap(reading(), NOW + 86_400), null)).toContain("⚠️ Последние данные инвертора за 07.12, счётчики могут относиться ко вчерашнему дню");
  });

  it("names the date in Russian", () => {
    expect(fmtDate(Date.UTC(2026, 0, 31, 12) / 1000, TZ)).toBe("31 января");
  });
});

describe("formatBattery", () => {
  it("explains the technical values", () => {
    const text = formatBattery(snap(), { ...opts, batteryLowPercent: 30 });
    expect(text.split("\n")).toEqual([
      "🔋 Батарея: 52%, разряжается 816 Вт",
      "⏳ До резерва 20%: примерно 4 ч 04 мин (при неизменной нагрузке)",
      "",
      "Запас сейчас: ≈5,4 кВт·ч из 10,4",
      "За сегодня: заряжено 0,4 кВт·ч · отдано 4,8 кВт·ч (дневные счётчики инвертора)",
      "",
      "⚙️ Напряжение батареи: 51,8 В",
      "⚙️ Ёмкость: 200 А·ч (≈10,4 кВт·ч)",
      "⚙️ Алерт, если заряд ниже 30%",
      "⚙️ Реле сети: Break (разомкнуто, сети нет)",
      "⚙️ GenDailyRunTime: 12,8 ч (значение неясно)",
      "ℹ️ Данные от 20:08 (2 мин назад)",
    ]);
  });

  it("names a capacity from the settings", () => {
    expect(formatBattery(snap(), { ...opts, capacityOverrideKwh: 10.24 })).toContain("⚙️ Ёмкость: 10,2 кВт·ч (задана в настройках)");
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
    expect(text).toContain("🔋 Батарея: 57%, заряжается 3,52 кВт");
    expect(text).not.toContain("⏳");
    expect(text).toContain("🔌 Сеть: ✅ есть, инвертор берёт 0 Вт"); // the fixture's TotalGridPower is 0
    expect(formatBattery(snap(r), opts)).toContain("⏳ Заряжается, время разряда не считается");
    expect(text).not.toContain("Солнце сейчас покрывает");
    expect(text).not.toContain("Генератор");
  });

  it("generator counts as running only with a frequency", () => {
    expect(snap(reading({}, { GenVoltage: "231", GeneratorFrequency: "50" })).generatorRunning).toBe(true);
    expect(snap(reading({}, { GenVoltage: "122.3", GeneratorFrequency: "0" })).generatorRunning).toBe(false);
  });

  it("no load and no sun: says so instead of 'sun covers the load'", () => {
    const idle = reading({ chargePower: null, dischargePower: null, batteryPower: 0, generationPower: 0, consumptionPower: 0 });
    expect(formatStatus(snap(idle), opts)).toContain("🔋 Батарея: 52%, без нагрузки");
    expect(formatBattery(snap(idle), opts)).toContain("⏳ Нагрузки нет, батарея не тратится");
  });
});

describe("grid on: the inverter does not see the house (real values, 2026-12-07)", () => {
  const gridOn = { GridRelayStatus: "Pull-in", TotalConsumptionPower: "0", UPSLoadPower: "0" };

  it("does not claim the house uses 0 W", () => {
    const r = reading({ chargePower: null, dischargePower: null, batteryPower: 0, generationPower: 0, consumptionPower: 0 }, gridOn);
    const text = formatStatus(snap(r), opts);
    expect(text).toContain("🏠 Дом: не видно, пока есть сеть");
    expect(text).not.toContain("Дом: 0 Вт");
    expect(formatBattery(snap(r), opts)).toContain("⏳ Дом питается от сети, батарея не тратится");
  });

  it("a 15 W trickle from the battery is standby, not '22 days left'", () => {
    const r = reading({ chargePower: null, dischargePower: 15, batteryPower: 15, generationPower: 0, consumptionPower: 0, batterySOC: 90 }, gridOn);
    const text = formatStatus(snap(r), opts);
    expect(text).not.toContain("хватит");
    expect(formatBattery(snap(r), opts)).toContain("⏳ Почти не расходуется, время разряда не считается");
  });

  it("during an outage the load is shown as usual", () => {
    const r = reading({ consumptionPower: 704 }, { GridRelayStatus: "Break" });
    expect(formatStatus(snap(r), opts)).toContain("🏠 Дом: 704 Вт");
  });
});
