import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildDashboard, demoReading, ringColor } from "../src/dashboard";
import { buildReading } from "../src/parse";
import { loadSettings } from "../src/settings";
import { formatStatus, Snapshot, type Reading } from "../src/status";
import { insertReadingStatement } from "../src/store";
import { fixtures, freshDb, initDataFields as fields, signInitData as sign } from "./helpers";

const OWNER = 42;
const T = 1796666898;
const settings = loadSettings({ TIMEZONE: "Europe/Kyiv" });

describe("buildDashboard", () => {
  const r = buildReading(100001, fixtures.stationLatest, fixtures.deviceLatest.deviceDataList[0]!, T) as unknown as Reading;

  it("shows the same numbers as /status", () => {
    const d = buildDashboard(r, [], [], settings, T + 120);
    const status = formatStatus(new Snapshot(r, T + 120, "Europe/Kyiv"), { reservePercent: 20 });
    expect(d.soc).toBe(52);
    expect(status).toContain("🔋 Батарея: 52%, разряжается 816 Вт");
    expect(d.flow).toBe("Разряд 816 Вт");
    expect(status).toContain("хватит примерно на 4 ч 04 мин");
    expect(d.runtime).toBe("хватит примерно на 4 ч 04 мин");
    expect(d.load).toBe("704 Вт");
    expect(d.grid).toEqual({ on: false, text: "нет" });
    expect(d.dataTime).toBe("20:08");
    expect(d.ring).toBe("amber");
  });

  it("ring colours: green above 60, amber 30-60, red below 30", () => {
    expect([ringColor(61), ringColor(60), ringColor(30), ringColor(29), ringColor(null)]).toEqual(["green", "amber", "amber", "red", "none"]);
  });

  it("demo reading looks real and is marked as demo", () => {
    const d = buildDashboard(demoReading(T), [], [], settings, T, true);
    expect(d.demo).toBe(true);
    expect(d.soc).toBeGreaterThanOrEqual(15);
    expect(d.grid.on).toBe(false);
  });
});

describe("/app and /api/dashboard", () => {
  it("serves the page with a strict CSP", async () => {
    const res = await SELF.fetch("https://example.com/app");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await res.text()).toContain("<h1>Дашборд</h1>");
  });

  it("demo data without login", async () => {
    const res = await SELF.fetch("https://example.com/api/dashboard?demo=1");
    const d = (await res.json()) as { demo: boolean; day: unknown[]; week: unknown[] };
    expect(res.status).toBe(200);
    expect(d.demo).toBe(true);
    expect(d.day.length).toBeGreaterThan(200);
    expect(d.week.length).toBeGreaterThan(150);
  });

  it("real data only with the owner's signature", async () => {
    const db = await freshDb();
    const now = Math.floor(Date.now() / 1000);
    await insertReadingStatement(db, buildReading(100001, { ...fixtures.stationLatest, lastUpdateTime: now - 60 }, fixtures.deviceLatest.deviceDataList[0]!, now - 30)).run();
    const post = (auth?: string) =>
      SELF.fetch("https://example.com/api/dashboard", { method: "POST", headers: auth ? { authorization: auth } : {} });

    expect((await post()).status).toBe(401);
    expect((await post("tma " + (await sign(fields(OWNER, now), "OTHER")))).status).toBe(401);
    expect((await post("tma " + (await sign(fields(7, now))))).status).toBe(403);
    expect((await SELF.fetch("https://example.com/api/dashboard")).status).toBe(405); // GET without demo

    const ok = await post("tma " + (await sign(fields(OWNER, now))));
    expect(ok.status).toBe(200);
    const d = (await ok.json()) as { demo: boolean; soc: number; day: { soc: number }[] };
    expect(d).toMatchObject({ demo: false, soc: 52 });
    expect(d.day).toHaveLength(1);
  });

  it("members: only while approved", async () => {
    const db = await freshDb();
    const now = Math.floor(Date.now() / 1000);
    const post = async () =>
      (await SELF.fetch("https://example.com/api/dashboard", { method: "POST", headers: { authorization: "tma " + (await sign(fields(7, now))) } })).status;
    await db.prepare("INSERT INTO members (user_id, name, status, added_at) VALUES (7, 'Mom', 'pending', ?)").bind(now).run();
    expect(await post()).toBe(403);
    await db.prepare("UPDATE members SET status = 'active' WHERE user_id = 7").run();
    expect(await post()).toBe(200);
    await db.prepare("DELETE FROM members WHERE user_id = 7").run();
    expect(await post()).toBe(403);
  });
});
