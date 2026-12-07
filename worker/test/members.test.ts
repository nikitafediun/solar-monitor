import { describe, expect, it } from "vitest";
import { handleUpdate } from "../src/bot";
import { buildReading } from "../src/parse";
import { loadSettings } from "../src/settings";
import { insertReadingStatement, kvSet } from "../src/store";
import { Telegram } from "../src/telegram";
import {
  activeMemberIds, consumeInvite, createInvite, hashCode, listMembers, openInvites, roleOf, INVITE_TTL_SECONDS,
} from "../src/members";
import { notify } from "../src/notify";
import { FakeFetch, fixtures, freshDb, json } from "./helpers";

const OWNER = 42;
const MOM = 7;
const T = 1796666898;
const SEND = "/botTEST/sendMessage";

async function setup() {
  const db = await freshDb();
  await insertReadingStatement(db, buildReading(100001, fixtures.stationLatest, fixtures.deviceLatest.deviceDataList[0]!, T)).run();
  await kvSet(db, "tg_bot_username", "ExampleTestBot", T);
  const f = new FakeFetch()
    .add(SEND, json({ ok: true, result: {} }))
    .add("/botTEST/answerCallbackQuery", json({ ok: true, result: true }))
    .add("/botTEST/setMyCommands", json({ ok: true, result: true }));
  const c = {
    db, tg: new Telegram("TEST", { fetch: f.fetch }), ownerId: OWNER,
    settings: loadSettings({ TIMEZONE: "Europe/Kyiv" }), now: T + 120, dashboardUrl: "https://example.test/app",
  };
  let n = 0;
  const msg = (from: number, text: string, chat = from) =>
    handleUpdate({ update_id: ++n, message: { chat: { id: chat }, from: { id: from, first_name: "Mom", username: "mom" }, text } }, c);
  const press = (from: number, data: string) =>
    handleUpdate({ update_id: ++n, callback_query: { id: `cb${n}`, data, from: { id: from }, message: { chat: { id: from } } } }, c);
  const sent = () => f.requests.filter((r) => r.path === SEND).map((r) => r.body as { chat_id: number; text: string; reply_markup?: any });
  /** The owner asks for an invite; returns the code from the link. */
  const invite = async () => {
    await msg(OWNER, "/invite");
    const text = sent().at(-1)!.text;
    return /start=([A-Za-z0-9_-]+)/.exec(text)![1]!;
  };
  return { db, c, f, msg, press, sent, invite };
}

describe("invites", () => {
  it("stores only the hash of the code, link works once, expires after 24 h", async () => {
    const db = await freshDb();
    const inv = await createInvite(db, T);
    const row = await db.prepare("SELECT * FROM invites").first<Record<string, unknown>>();
    expect(JSON.stringify(row)).not.toContain(inv.code);
    expect(row!["token_hash"]).toBe(await hashCode(inv.code));
    expect(inv.code).toMatch(/^[A-Za-z0-9_-]{22}$/);

    const joiner = { userId: MOM, name: "Mom", username: null };
    expect(await consumeInvite(db, inv.code, joiner, T + INVITE_TTL_SECONDS)).toBeNull(); // expired
    expect(await consumeInvite(db, inv.code, joiner, T + 10)).toBe(inv.id);
    expect(await consumeInvite(db, inv.code, { ...joiner, userId: 8 }, T + 11)).toBeNull(); // used
    expect(await roleOf(db, MOM, OWNER)).toBe("pending");
    expect(await roleOf(db, 8, OWNER)).toBeNull();
    expect(await openInvites(db, T + 12)).toEqual([]);
  });

  it("rejects malformed codes without touching the database", async () => {
    const db = await freshDb();
    expect(await consumeInvite(db, "short", { userId: MOM, name: "x", username: null }, T)).toBeNull();
    expect(await consumeInvite(db, "a'; DROP TABLE members;--aaaaaaa", { userId: MOM, name: "x", username: null }, T)).toBeNull();
  });
});

describe("member access through the bot", () => {
  it("full flow: invite, request, approve, use, remove", async () => {
    const { db, msg, press, sent, invite } = await setup();

    // a stranger is ignored
    expect(await msg(MOM, "/status")).toBe("ignored");
    expect(await msg(MOM, "/start wrongcodewrongcodewrong")).toBe("ignored");

    const code = await invite();
    expect(sent().at(-1)!.text).toContain("https://t.me/ExampleTestBot?start=");

    // the member opens the link
    expect(await msg(MOM, `/start ${code}`)).toBe("answered");
    const [toMom, toOwner] = sent().slice(-2);
    expect(toMom!.chat_id).toBe(MOM);
    expect(toMom!.text).toContain("Запрос отправлен владельцу");
    expect(toOwner!.chat_id).toBe(OWNER);
    expect(toOwner!.text).toContain("Mom (@mom)");
    expect(toOwner!.reply_markup.inline_keyboard[0].map((b: any) => b.callback_data)).toEqual([`ap:${MOM}`, `rj:${MOM}`]);

    // pending: no data yet; and they cannot approve themselves
    await msg(MOM, "/status");
    expect(sent().at(-1)!.text).toContain("ждёт подтверждения");
    expect(await press(MOM, `ap:${MOM}`)).toBe("ignored");
    expect(await roleOf(db, MOM, OWNER)).toBe("pending");

    // owner approves
    await press(OWNER, `ap:${MOM}`);
    expect(await roleOf(db, MOM, OWNER)).toBe("active");
    expect(sent().at(-1)).toMatchObject({ chat_id: MOM });
    expect(sent().at(-1)!.text).toContain("Владелец открыл вам доступ");

    // member can read the status, not the owner commands
    await msg(MOM, "/status");
    expect(sent().at(-1)!.text).toContain("Батарея: 52%");
    await msg(MOM, "/members");
    expect(sent().at(-1)!.text).not.toContain("Mom (@mom)");
    expect(sent().at(-1)!.text).not.toContain("/invite");
    expect(await press(MOM, `rm:${OWNER}`)).toBe("ignored");

    // owner sees the list, with no activity data
    await msg(OWNER, "/members");
    const list = sent().at(-1)!;
    expect(list.text).toContain("Mom (@mom), id 7");
    expect(list.text).toContain("есть доступ");
    expect(list.text).not.toMatch(/последн|заходил|активн/i);
    expect(list.reply_markup.inline_keyboard[0][0].callback_data).toBe(`rm:${MOM}`);

    // removal works at once
    await press(OWNER, `rm:${MOM}`);
    expect(sent().at(-1)!.text).toContain("Удалён");
    expect(await msg(MOM, "/status")).toBe("ignored");
    expect(await listMembers(db)).toEqual([]);
  });

  it("owner can reject a request and revoke an unused invite", async () => {
    const { db, msg, press, sent, invite } = await setup();
    await msg(MOM, `/start ${await invite()}`);
    await press(OWNER, `rj:${MOM}`);
    expect(await roleOf(db, MOM, OWNER)).toBeNull();
    expect(sent().some((m) => m.chat_id === MOM && m.text.includes("отклонил"))).toBe(true);

    const code = await invite();
    await msg(OWNER, "/invites");
    const id = sent().at(-1)!.reply_markup.inline_keyboard[0][0].callback_data.slice(3);
    await press(OWNER, `rv:${id}`);
    expect(sent().at(-1)!.text).toContain("отозвано");
    expect(await msg(8, `/start ${code}`)).toBe("ignored");
  });

  it("ignores groups and bots", async () => {
    const { msg, invite } = await setup();
    const code = await invite();
    expect(await msg(MOM, `/start ${code}`, -100123)).toBe("ignored"); // group chat
    expect(await msg(OWNER, "/status", -100123)).toBe("ignored");
  });

  it("owner help shows the member commands and sets the owner's menu", async () => {
    const { f, msg, sent } = await setup();
    await msg(OWNER, "/help");
    expect(sent().at(-1)!.text).toContain("/members");
    const menu = f.requests.find((r) => r.path === "/botTEST/setMyCommands")!.body;
    expect(menu.scope).toEqual({ type: "chat", chat_id: OWNER });
  });
});

describe("alerts for members", () => {
  it("house alerts go to active members, technical ones only to the owner", async () => {
    const db = await freshDb();
    const now = T + 60;
    const reading = buildReading(100001, { ...fixtures.stationLatest, batterySOC: 20 }, fixtures.deviceLatest.deviceDataList[0]!, T);
    await insertReadingStatement(db, reading).run();
    await db.prepare("INSERT INTO members (user_id, name, status, added_at) VALUES (7, 'Mom', 'active', 0), (8, 'Kid', 'pending', 0)").run();
    expect(await activeMemberIds(db)).toEqual([MOM]);

    const f = new FakeFetch().add(SEND, json({ ok: true, result: {} }));
    const tg = new Telegram("TEST", { fetch: f.fetch });
    const settings = loadSettings({ TIMEZONE: "Europe/Kyiv" });
    await notify(db, tg, OWNER, { kind: "auth_rejected", error: "bad password", apiCalls: 1 } as never, settings, now, 10);
    const sent = f.requests.map((r) => r.body as { chat_id: number; text: string });
    const toMom = sent.filter((m) => m.chat_id === MOM).map((m) => m.text);
    const toOwner = sent.filter((m) => m.chat_id === OWNER).map((m) => m.text);
    expect(toOwner.length).toBeGreaterThan(toMom.length);
    expect(toMom.length).toBeGreaterThan(0);
    expect(toMom.join("\n")).toContain("20%");
    expect(toMom.join("\n")).not.toMatch(/Deye/);
    expect(sent.some((m) => m.chat_id === 8)).toBe(false);
  });
});
