import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { handleUpdate, keyboard, secretMatches } from "../src/bot";
import { buildReading } from "../src/parse";
import { loadSettings } from "../src/settings";
import { insertReadingStatement } from "../src/store";
import { Telegram } from "../src/telegram";
import { FakeFetch, fixtures, freshDb, json } from "./helpers";

const OWNER = 42;
const T = 1796666898;
const SEND = "/botTEST/sendMessage";

async function ctx() {
  const db = await freshDb();
  await insertReadingStatement(db, buildReading(100001, fixtures.stationLatest, fixtures.deviceLatest.deviceDataList[0]!, T)).run();
  const f = new FakeFetch().add(SEND, json({ ok: true, result: {} })).add("/botTEST/answerCallbackQuery", json({ ok: true, result: true }));
  const c = {
    db, tg: new Telegram("TEST", { fetch: f.fetch }), ownerId: OWNER,
    settings: loadSettings({ TIMEZONE: "Europe/Kyiv" }), now: T + 120, dashboardUrl: "https://example.test/app",
  };
  return { c, f, sent: () => f.requests.filter((r) => r.path === SEND).map((r) => r.body) };
}
const msg = (text: string, id = 1, chat = OWNER, from = chat) => ({ update_id: id, message: { chat: { id: chat }, from: { id: from, first_name: "U" }, text } });

describe("webhook security", () => {
  it("compares the secret correctly", async () => {
    expect(await secretMatches("abc", "abc")).toBe(true);
    expect(await secretMatches("abd", "abc")).toBe(false);
    expect(await secretMatches(null, "abc")).toBe(false);
    expect(await secretMatches("", "")).toBe(false);
  });

  it("rejects a request without the secret header", async () => {
    const res = await SELF.fetch("https://example.com/telegram", { method: "POST", body: JSON.stringify(msg("/status")) });
    expect(res.status).toBe(401);
  });

  it("rejects a wrong secret", async () => {
    const res = await SELF.fetch("https://example.com/telegram", {
      method: "POST", headers: { "x-telegram-bot-api-secret-token": "wrong" }, body: JSON.stringify(msg("/status")),
    });
    expect(res.status).toBe(401);
  });

  it("answers strangers with silence", async () => {
    const { c, f } = await ctx();
    expect(await handleUpdate(msg("/status", 1, 999), c)).toBe("ignored");
    expect(f.requests).toHaveLength(0);
  });
});

describe("commands and buttons", () => {
  it("/status answers with current values and the buttons", async () => {
    const { c, sent } = await ctx();
    expect(await handleUpdate(msg("/status"), c)).toBe("answered");
    const body = sent()[0]!;
    expect(body.chat_id).toBe(OWNER);
    expect(body.text).toContain("Батарея: 52%, разряжается 816 Вт");
    expect(body.reply_markup).toEqual(keyboard("https://example.test/app"));
    expect(body.reply_markup.inline_keyboard.at(-1)[0]).toEqual({ text: "Открыть дашборд", web_app: { url: "https://example.test/app" } });
  });

  it("/today, /ping and @botname suffix", async () => {
    const { c, sent } = await ctx();
    await handleUpdate(msg("/today", 1), c);
    await handleUpdate(msg("/ping@ExampleSolarBot", 2), c);
    expect(sent()[0]!.text).toContain("🏠 Дом: 4,8 кВт·ч");
    // one evening reading: the lifetime counters start there, and the text says so
    expect(sent()[0]!.text).toContain("   заряжено 0,0 · отдано 0,0 кВт·ч ✅ сходится");
    expect(sent()[0]!.text).toMatch(/⚠️ Счёт с \d\d:\d\d: замера около полуночи нет/);
    expect(sent()[0]!.text).toContain("🔌 Из сети: нет данных");
    expect(sent()[0]!.parse_mode).toBeUndefined();
    expect(sent()[1]!.text).toContain("Бот на связи");
  });

  it("buttons: battery and chart", async () => {
    const { c, f, sent } = await ctx();
    const press = (data: string, id: number) => ({ update_id: id, callback_query: { id: `cb${id}`, data, from: { id: OWNER }, message: { chat: { id: OWNER } } } });
    await handleUpdate(press("battery", 1), c);
    await handleUpdate(press("chart", 2), c);
    expect(sent()[0]!.text).toContain("⏳ До резерва 20%: примерно 4 ч 04 мин (при неизменной нагрузке)");
    expect(sent()[0]!.text).toContain("⚙️ Алерт, если заряд ниже 30%");
    expect(sent()[1]!.text).toContain("📈 Заряд батареи за 24 ч");
    expect(sent()[1]!.text).toContain("<pre>");
    expect(sent()[1]!.parse_mode).toBe("HTML");
    expect(f.paths().filter((p) => p.endsWith("answerCallbackQuery"))).toHaveLength(2);
  });

  it("unknown text gets the help", async () => {
    const { c, sent } = await ctx();
    await handleUpdate(msg("привет"), c);
    expect(sent()[0]!.text).toContain("/status");
  });

  it("a redelivered update is answered only once", async () => {
    const { c, sent } = await ctx();
    expect(await handleUpdate(msg("/status", 7), c)).toBe("answered");
    expect(await handleUpdate(msg("/status", 7), c)).toBe("duplicate");
    expect(sent()).toHaveLength(1);
  });
});

