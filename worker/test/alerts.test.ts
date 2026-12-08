import { describe, expect, it } from "vitest";
import { DEFAULT_ALERTS as S, dataAlerts, failureAlerts, type AlertStates, type Outgoing } from "../src/alerts";
import type { RunOutcome } from "../src/cron";
import { ALERTS_KEY, notify, summaryDue } from "../src/notify";
import { buildReading } from "../src/parse";
import { loadSettings } from "../src/settings";
import { Snapshot, type Reading } from "../src/status";
import { insertReadingStatement, kvGet } from "../src/store";
import { Telegram } from "../src/telegram";
import { clone, FakeFetch, fixtures, freshDb, json } from "./helpers";

const T = 1796666898; // fixture lastUpdateTime
const TZ = "Europe/Kyiv";
type Point = { key: string; value: unknown };

function reading(station: Record<string, unknown> = {}, dev: Record<string, unknown> = {}): Reading {
  const item = clone(fixtures.deviceLatest.deviceDataList[0]!) as { dataList: Point[] };
  for (const p of item.dataList) if (p.key in dev) p.value = dev[p.key];
  return buildReading(100001, { ...clone(fixtures.stationLatest), ...station }, item, T) as unknown as Reading;
}
const snap = (r: Reading, now = T + 60) => new Snapshot(r, now, TZ);
/** A reading the cloud made one minute before `now` (not stale). */
const at = (now: number, station: Record<string, unknown> = {}, dev: Record<string, unknown> = {}) =>
  snap(reading({ lastUpdateTime: now - 60, ...station }, dev), now);

/** Apply every state change, as if Telegram accepted all messages. */
function apply(states: AlertStates, out: Outgoing[]): string[] {
  for (const o of out) states[o.key] = o.state;
  return out.filter((o) => o.text !== null).map((o) => o.text!);
}

describe("data alerts", () => {
  it("first grid observation is silent, then lost and back", () => {
    const st: AlertStates = {};
    expect(apply(st, dataAlerts(at(T, {}, { GridRelayStatus: "Pull-in" }), st, S))).toEqual([]);
    expect(apply(st, dataAlerts(at(T + 120, {}, { GridRelayStatus: "Break" }), st, S))).toEqual(["⚡ Сеть пропала. Дом работает от батареи и солнца.\n🔋 52%, хватит примерно на 4 ч 04 мин (при неизменной нагрузке)"]);
    expect(apply(st, dataAlerts(at(T + 180, {}, { GridRelayStatus: "Break" }), st, S))).toEqual([]);
    const back = apply(st, dataAlerts(at(T + 120 + 3600, {}, { GridRelayStatus: "Pull-in" }), st, S));
    expect(back[0]).toBe("✅ Сеть вернулась. Её не было 1 ч 00 мин.\n🔋 Батарея: 52%");
  });

  it("battery below 30 %: once, reminder after an hour, recovery at 35 %", () => {
    const st: AlertStates = { grid_off: { active: true, since: T, lastSent: T } };
    expect(apply(st, dataAlerts(at(T, { batterySOC: 29 }), st, S))).toEqual(["🪫 Заряд батареи 29%, ниже порога 30%.\n⏳ Хватит примерно на 1 ч 09 мин (при неизменной нагрузке)"]);
    expect(apply(st, dataAlerts(at(T + 600, { batterySOC: 28 }), st, S))).toEqual([]);
    expect(apply(st, dataAlerts(at(T + 3700, { batterySOC: 27 }), st, S))[0]).toMatch(/^🪫 Напоминание: заряд батареи 27%/);
    expect(apply(st, dataAlerts(at(T + 3800, { batterySOC: 33 }), st, S))).toEqual([]); // inside the margin
    expect(apply(st, dataAlerts(at(T + 3900, { batterySOC: 35 }), st, S))).toEqual(["✅ Заряд батареи восстановился: 35%."]);
  });

  it("no data for 20 minutes, battery and grid not judged meanwhile, then back", () => {
    const st: AlertStates = {};
    const stale = apply(st, dataAlerts(snap(reading({ batterySOC: 10 }), T + 21 * 60), st, S, "HTTP 503"));
    expect(stale).toHaveLength(1);
    expect(stale[0]).toContain("📡 Нет новых данных уже 21 мин");
    expect(stale[0]).toContain("Облако Deye тоже не отвечает: HTTP 503");
    expect(apply(st, dataAlerts(snap(reading({ batterySOC: 10 }), T + 25 * 60), st, S))).toEqual([]);
    const fresh = reading({ lastUpdateTime: T + 40 * 60 });
    expect(apply(st, dataAlerts(snap(fresh, T + 41 * 60), st, S))[0]).toContain("✅ Данные снова поступают");
  });
});

describe("failure alerts", () => {
  const q = { used: 10, limit: 100_000, month: "2026-12" };

  it("Deye down only after two failed runs in a row, once, then recovery", () => {
    const st: AlertStates = {};
    const fail = { kind: "deye_failed", error: "HTTP 503" } as const;
    expect(apply(st, failureAlerts(fail, st, T, S, q, 10))).toEqual([]);
    expect(apply(st, failureAlerts(fail, st, T + 300, S, q, 15))[0]).toContain("облако Deye не отвечает (2 запуска подряд)");
    expect(apply(st, failureAlerts(fail, st, T + 600, S, q, 20))).toEqual([]);
    expect(apply(st, failureAlerts({ kind: "ok" }, st, T + 900, S, q, 25))[0]).toContain("Deye снова работает");
    expect(st["deye_down"]!.count).toBe(0);
  });

  it("one flaky run resets silently", () => {
    const st: AlertStates = {};
    apply(st, failureAlerts({ kind: "deye_failed", error: "x" }, st, T, S, q, 0));
    expect(apply(st, failureAlerts({ kind: "ok" }, st, T + 300, S, q, 5))).toEqual([]);
    expect(st["deye_down"]!.count).toBe(0);
  });

  it("login rejected: one message while paused, recovery when collecting again", () => {
    const st: AlertStates = {};
    expect(apply(st, failureAlerts({ kind: "auth_rejected", error: "Incorrect password" }, st, T, S, q, 0))[0]).toContain("Deye отклонил вход");
    expect(apply(st, failureAlerts({ kind: "paused" }, st, T + 300, S, q, 5))).toEqual([]);
    expect(apply(st, failureAlerts({ kind: "ok" }, st, T + 600, S, q, 10))).toEqual(["✅ Вход в Deye снова работает, сбор данных идёт."]);
  });

  it("80 % of the quota: once per month, recovery in the next month", () => {
    const st: AlertStates = {};
    const high = { used: 80_001, limit: 100_000, month: "2026-12" };
    expect(apply(st, failureAlerts({ kind: "ok" }, st, T, S, high, 0))[0]).toContain("Использовано 80% месячного лимита");
    expect(apply(st, failureAlerts({ kind: "ok" }, st, T + 300, S, { ...high, used: 85_000 }, 5))).toEqual([]);
    expect(apply(st, failureAlerts({ kind: "ok" }, st, T + 600, S, { used: 5, limit: 100_000, month: "2027-01" }, 10))[0]).toContain("снова ниже 80%");
  });

  it("D1 errors are reported at most once an hour when the state cannot be saved", () => {
    const fail = { kind: "storage_failed", error: "D1_ERROR: boom" } as const;
    expect(failureAlerts(fail, {}, T, S, null, 17)).toEqual([]);
    expect(failureAlerts(fail, {}, T, S, null, 0)[0]!.text).toContain("базу D1");
  });
});

describe("daily summary", () => {
  const s = loadSettings({ TIMEZONE: TZ, DAILY_SUMMARY_HOUR: "21" });
  it("is due at 21:xx Kyiv time, once per day", () => {
    const at2100 = Date.UTC(2026, 11, 7, 19, 0) / 1000; // 21:00 in Kyiv
    expect(summaryDue({}, at2100, s)).toBe("2026-12-07");
    expect(summaryDue({ daily_summary: { active: false, since: null, lastSent: at2100, detail: "2026-12-07" } }, at2100 + 300, s)).toBeNull();
    expect(summaryDue({}, at2100 - 3600, s)).toBeNull();
  });
});

describe("notify (D1 + fake Telegram)", () => {
  const ok = () => json({ ok: true, result: {} });
  const settings = loadSettings({ TIMEZONE: TZ });
  const collected: RunOutcome = { kind: "ok", result: { stations: 1, newReadings: 1, apiCalls: 2, inventoryRefreshed: false, latest: [] } };
  const sendPath = "/botTEST/sendMessage";

  async function setup(stationOverrides: Record<string, unknown> = {}) {
    const db = await freshDb();
    await insertReadingStatement(db, buildReading(100001, { ...fixtures.stationLatest, ...stationOverrides }, fixtures.deviceLatest.deviceDataList[0]!, T)).run();
    return db;
  }

  it("sends to the owner, saves state, and a repeated run sends nothing", async () => {
    const db = await setup({ batterySOC: 20 });
    const f = new FakeFetch().add(sendPath, ok());
    const tg = new Telegram("TEST", { fetch: f.fetch });
    const r1 = await notify(db, tg, 42, collected, settings, T + 60, 5);
    expect(r1.sent).toEqual(["battery_low"]);
    expect(f.requests[0]!.body).toMatchObject({ chat_id: 42, text: "🪫 Заряд батареи 20%, ниже порога 30%.\n⏳ Хватит примерно на 0 мин (при неизменной нагрузке)" });

    const r2 = await notify(db, tg, 42, collected, settings, T + 120, 10);
    expect(r2.sent).toEqual([]);
    expect(f.requests).toHaveLength(1);
  });

  it("keeps the state when Telegram fails, so the next run retries", async () => {
    const db = await setup({ batterySOC: 20 });
    const failing = new FakeFetch().add(sendPath, json({ ok: false, description: "Bad Gateway" }, 502));
    const r1 = await notify(db, new Telegram("TEST", { fetch: failing.fetch }), 42, collected, settings, T + 60, 5);
    expect(r1).toEqual({ sent: [], failed: ["battery_low"], memberFailed: 0 });
    expect((await kvGet<AlertStates>(db, ALERTS_KEY))?.value["battery_low"]).toBeUndefined();

    const f = new FakeFetch().add(sendPath, ok());
    const r2 = await notify(db, new Telegram("TEST", { fetch: f.fetch }), 42, collected, settings, T + 120, 10);
    expect(r2.sent).toEqual(["battery_low"]);
  });

  it("sends the 21:00 summary once", async () => {
    const db = await setup();
    const at2100 = Date.UTC(2026, 11, 7, 19, 2) / 1000;
    const f = new FakeFetch().add(sendPath, ok());
    const tg = new Telegram("TEST", { fetch: f.fetch });
    const r1 = await notify(db, tg, 42, collected, settings, at2100, 2);
    expect(r1.sent).toContain("daily_summary");
    const summary = f.requests.find((q) => String(q.body.text).startsWith("📋 Сводка за день"))!;
    expect(summary.body.text).toMatch(/^📋 Сводка за день\n\n📅 Сегодня, 7 декабря\n/);
    expect(summary.body.text).toContain("🏠 Дом: 4,8 кВт·ч");
    expect(summary.body.text).toContain("замера около полуночи нет");
    expect(summary.body.text).toContain("\n\nСейчас:\n☀️ Солнце: сейчас");
    const before = f.requests.length;
    await notify(db, tg, 42, collected, settings, at2100 + 300, 7);
    expect(f.requests.filter((q) => String(q.body.text).startsWith("📋 Сводка")).length).toBe(1);
    expect(f.requests.length).toBe(before); // the repeated run sends nothing new
  });
});
