/**
 * Telegram webhook: commands /status, /today, /ping (+ /start, /help),
 * inline buttons under every answer, and the owner's member-access commands
 * /invite, /members, /invites (see members.ts).
 *
 * Security, in this order:
 * 1. The X-Telegram-Bot-Api-Secret-Token header must equal
 *    TELEGRAM_WEBHOOK_SECRET (constant-time compare), else 401.
 * 2. Only private chats of the owner and of approved members are answered
 *    (role looked up on every update); a stranger only gets an answer to a
 *    valid invite link. Everything else gets an empty 200 and no reply.
 * 3. update_id is remembered: a redelivered update is ignored, so a retry
 *    by Telegram never produces a second answer.
 */
import type { Settings } from "./settings";
import { loadDayEnergy } from "./energy";
import { Snapshot, batteryLines, fmtAge, formatStatus, formatToday, startOfLocalDay, zoned, type StatusOptions } from "./status";
import { apiCallsSince, dayStats, hourlySoc, kvGet, kvSet, latestReading } from "./store";
import type { InlineKeyboard, Telegram } from "./telegram";
import { utcDay } from "./util";
import {
  approveMember, consumeInvite, createInvite, getMember, listMembers, openInvites, removeMember, revokeInvite, roleOf, type Role,
} from "./members";

export const SECRET_HEADER = "x-telegram-bot-api-secret-token";
const LAST_UPDATE_KEY = "tg_last_update_id";

export async function secretMatches(given: string | null, expected: string): Promise<boolean> {
  if (!given || !expected) return false;
  // hash both sides so the lengths are equal and nothing leaks through timing
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export function keyboard(dashboardUrl: string | null): InlineKeyboard {
  const rows: InlineKeyboard["inline_keyboard"] = [
    [
      { text: "Статус", callback_data: "status" },
      { text: "Сегодня", callback_data: "today" },
    ],
    [
      { text: "Батарея", callback_data: "battery" },
      { text: "График", callback_data: "chart" },
    ],
  ];
  if (dashboardUrl) rows.push([{ text: "Открыть дашборд", web_app: { url: dashboardUrl } }]);
  return { inline_keyboard: rows };
}

const SPARK = "▁▂▃▄▅▆▇█";

/** Battery % over the last 24 h, one character per hour (· = no data). */
export function sparkline(points: { hour: number; soc: number | null }[], fromHour: number, hours = 24): string {
  const byHour = new Map(points.map((p) => [p.hour, p.soc]));
  let line = "";
  for (let h = fromHour; h < fromHour + hours; h++) {
    const soc = byHour.get(h);
    line += soc === null || soc === undefined ? "·" : SPARK[Math.min(7, Math.max(0, Math.floor((soc / 100) * 8)))];
  }
  return line;
}

export interface Ctx {
  db: D1Database;
  tg: Telegram;
  ownerId: number;
  role: Role | null;
  settings: Settings;
  now: number;
  dashboardUrl: string | null;
}

const statusOpts = (s: Settings): StatusOptions => ({
  reservePercent: s.reservePercent,
  capacityOverrideKwh: s.capacityOverrideKwh,
  staleMinutes: s.alerts.staleMinutes,
});

/** Text for a command or button. Unknown input gets the help text. */
export async function answer(cmd: string, c: Ctx): Promise<string> {
  const snap = new Snapshot(await latestReading(c.db), c.now, c.settings.timeZone);
  switch (cmd) {
    case "status":
      return formatStatus(snap, statusOpts(c.settings));
    case "today": {
      const midnight = startOfLocalDay(c.now, c.settings.timeZone);
      const energy = await loadDayEnergy(c.db, snap, midnight, c.settings.capacityOverrideKwh);
      return formatToday(snap, await dayStats(c.db, midnight), energy);
    }
    case "battery": {
      if (!snap.hasData) return "Данных пока нет.";
      const r = snap.r!;
      const lines = batteryLines(snap, statusOpts(c.settings));
      lines.push(`Напряжение: ${r.battery_voltage ?? "нет данных"} В, ёмкость: ${r.battery_rated_ah ?? "нет данных"} А·ч`);
      lines.push(`Порог алерта: ${c.settings.alerts.batteryLowPercent}%, резерв в оценке: ${c.settings.reservePercent}%`);
      lines.push(fmtAge(snap));
      return lines.join("\n");
    }
    case "chart": {
      const fromHour = Math.floor(c.now / 3600) - 23;
      const pts = await hourlySoc(c.db, fromHour * 3600);
      const values = pts.map((p) => p.soc).filter((v): v is number => v !== null);
      if (!values.length) return "За последние 24 часа данных нет.";
      return [
        "Заряд батареи за 24 ч (по часам, слева раньше):",
        sparkline(pts, fromHour),
        `мин ${Math.min(...values).toFixed(0)}%, макс ${Math.max(...values).toFixed(0)}%, сейчас ${snap.batterySoc?.toFixed(0) ?? "?"}%`,
        "Подробный график: кнопка «Открыть дашборд».",
      ].join("\n");
    }
    case "ping": {
      const calls = await apiCallsSince(c.db, utcDay(c.now));
      const total = Object.values(calls).reduce((a, b) => a + b, 0);
      const age = snap.ageSeconds;
      return [
        "Бот на связи (Cloudflare Worker).",
        snap.hasData ? fmtAge(snap) : "Данных пока нет.",
        `Вызовов Deye сегодня (UTC): ${total}`,
        age !== null && age > c.settings.alerts.staleMinutes * 60 ? "Внимание: данные устарели." : "",
      ].filter(Boolean).join("\n");
    }
    default:
      return helpText(c.role === "owner");
  }
}

export function helpText(owner: boolean): string {
  const lines = [
    "Команды:",
    "/status — что происходит сейчас",
    "/today — итоги дня",
    "/ping — проверка, что бот и сбор данных работают",
  ];
  if (owner) {
    lines.push(
      "",
      "Доступ для других участников (видите только вы):",
      "/invite — ссылка-приглашение (одна, на 24 часа)",
      "/members — кто имеет доступ, удалить",
      "/invites — неиспользованные ссылки, отозвать",
    );
  }
  lines.push("Или кнопки ниже.");
  return lines.join("\n");
}

const COMMANDS: Record<string, string> = {
  "/status": "status",
  "/today": "today",
  "/ping": "ping",
  "/start": "help",
  "/help": "help",
  "/invite": "invite",
  "/members": "members",
  "/invites": "invites",
};
const OWNER_ONLY = new Set(["invite", "members", "invites"]);
const MEMBER_COMMANDS = ["status", "today", "ping", "battery", "chart", "help"];

type User = { id?: number; first_name?: string; last_name?: string; username?: string; is_bot?: boolean };
type Chat = { id?: number; type?: string };
export type Update = {
  update_id?: number;
  message?: { chat?: Chat; from?: User; text?: string };
  callback_query?: { id?: string; data?: string; from?: User; message?: { chat?: Chat } };
};

const BOT_USERNAME_KEY = "tg_bot_username";

/** The bot's @username for invite links, from getMe, cached in D1. */
export async function botUsername(c: Pick<Ctx, "db" | "tg" | "now">): Promise<string> {
  const cached = await kvGet<string>(c.db, BOT_USERNAME_KEY);
  if (cached) return cached.value;
  const me = (await c.tg.call("getMe", {})) as { username?: string };
  if (!me.username) throw new Error("getMe returned no username");
  await kvSet(c.db, BOT_USERNAME_KEY, me.username, c.now);
  return me.username;
}

const displayName = (u: User) => [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || "без имени";
const who = (m: { name: string; username: string | null }) => (m.username ? `${m.name} (@${m.username})` : m.name);
const dmy = (ts: number, tz: string) => {
  const z = zoned(ts, tz);
  return `${z.dm}.${z.day.slice(0, 4)} ${z.hm}`;
};

type Reply = { text: string; keyboard?: InlineKeyboard; to?: number };

/** Owner commands and buttons: invites and members. */
async function ownerAction(cmd: string, arg: string, c: Ctx): Promise<Reply[]> {
  const tz = c.settings.timeZone;
  switch (cmd) {
    case "invite": {
      const inv = await createInvite(c.db, c.now);
      const link = `https://t.me/${await botUsername(c)}?start=${inv.code}`;
      return [{
        text: [
          "Ссылка-приглашение (сработает один раз, до " + dmy(inv.expiresAt, tz) + "):",
          link,
          "",
          "Отправьте её тому, кому хотите дать доступ. Когда он откроет ссылку и нажмёт «Старт», я спрошу вас, пускать ли его.",
          `Номер приглашения: ${inv.id}. Отозвать: /invites`,
        ].join("\n"),
      }];
    }
    case "members": {
      const members = await listMembers(c.db);
      if (!members.length) return [{ text: "Кроме вас доступа ни у кого нет. Пригласить: /invite" }];
      const lines = ["Доступ к боту и дашборду:", ""];
      const rows: InlineKeyboard["inline_keyboard"] = [];
      members.forEach((m, i) => {
        const state = m.status === "active" ? "есть доступ" : "ждёт вашего ответа";
        lines.push(`${i + 1}. ${who(m)}, id ${m.userId}`);
        lines.push(`   ${state}, с ${dmy(m.addedAt, tz)}, приглашение ${m.inviteId ?? "?"}`);
        rows.push([{ text: `Удалить: ${i + 1}. ${m.name}`.slice(0, 60), callback_data: `rm:${m.userId}` }]);
      });
      lines.push("", "Удаление действует сразу: бот перестанет отвечать, дашборд перестанет открываться.");
      return [{ text: lines.join("\n"), keyboard: { inline_keyboard: rows } }];
    }
    case "invites": {
      const invites = await openInvites(c.db, c.now);
      if (!invites.length) return [{ text: "Неиспользованных приглашений нет." }];
      const lines = ["Неиспользованные приглашения:"];
      const rows: InlineKeyboard["inline_keyboard"] = [];
      for (const inv of invites) {
        lines.push(`${inv.id}: создано ${dmy(inv.createdAt, tz)}, действует до ${dmy(inv.expiresAt, tz)}`);
        rows.push([{ text: `Отозвать ${inv.id}`, callback_data: `rv:${inv.id}` }]);
      }
      return [{ text: lines.join("\n"), keyboard: { inline_keyboard: rows } }];
    }
    case "ap": {
      const id = Number(arg);
      const m = await getMember(c.db, id);
      if (!m || !(await approveMember(c.db, id))) return [{ text: "Этого запроса уже нет." }];
      return [
        { text: `Готово: ${who(m)} получил доступ. Список: /members` },
        { to: id, text: `Владелец открыл вам доступ.\n\n${helpText(false)}`, keyboard: keyboard(c.dashboardUrl) },
      ];
    }
    case "rj": {
      const id = Number(arg);
      const m = await getMember(c.db, id);
      if (!m || m.status !== "pending" || !(await removeMember(c.db, id))) return [{ text: "Этого запроса уже нет." }];
      return [{ text: `Отклонено: ${who(m)}.` }, { to: id, text: "Владелец отклонил запрос." }];
    }
    case "rm": {
      const id = Number(arg);
      const m = await getMember(c.db, id);
      if (!m || !(await removeMember(c.db, id))) return [{ text: "Такого участника уже нет. Список: /members" }];
      return [{ text: `Удалён: ${who(m)}. Доступ закрыт.` }];
    }
    case "rv":
      return [{ text: (await revokeInvite(c.db, arg)) ? `Приглашение ${arg} отозвано.` : `Приглашение ${arg} уже использовано или отозвано.` }];
  }
  return [];
}

/** Someone without access opened an invite link. */
async function join(code: string, from: User, c: Ctx): Promise<Reply[]> {
  const userId = from.id!;
  const joiner = { userId, name: displayName(from), username: from.username ?? null };
  const inviteId = await consumeInvite(c.db, code, joiner, c.now);
  if (!inviteId) return []; // wrong, used or expired code: silence, like for any stranger
  return [
    { to: userId, text: "Запрос отправлен владельцу. Как только он подтвердит, бот начнёт отвечать." },
    {
      to: c.ownerId,
      text: `Запрос доступа: ${who(joiner)}, id ${userId}, по приглашению ${inviteId}.\nПускать?`,
      keyboard: { inline_keyboard: [[
        { text: "Разрешить", callback_data: `ap:${userId}` },
        { text: "Отклонить", callback_data: `rj:${userId}` },
      ]] },
    },
  ];
}

/**
 * Handle one webhook update. Returns what happened, for logs and tests.
 *
 * Who may do what (checked on every update, so removal works at once):
 *   owner (the secret chat id): everything, including /invite, /members, /invites
 *   active member: status commands and buttons
 *   pending member: only a "waiting" note
 *   anyone else: only /start <valid invite code>; otherwise silence
 * Only private chats: in a group, chat.id differs from the user's id.
 */
export async function handleUpdate(update: Update, c0: Omit<Ctx, "role">): Promise<"answered" | "ignored" | "duplicate"> {
  const cb = update.callback_query;
  const from = update.message?.from ?? cb?.from;
  const chat = update.message?.chat ?? cb?.message?.chat;
  const userId = from?.id;
  if (typeof userId !== "number" || from?.is_bot || chat?.id !== userId) return "ignored";

  const id = typeof update.update_id === "number" ? update.update_id : null;
  if (id !== null) {
    const last = await kvGet<number>(c0.db, LAST_UPDATE_KEY);
    if (last && id <= last.value) return "duplicate";
  }

  const role = await roleOf(c0.db, userId, c0.ownerId);
  const c: Ctx = { ...c0, role };
  let replies: Reply[] = [];

  if (cb) {
    // stop the button's loading spinner; failure here is harmless
    if (role) await c.tg.call("answerCallbackQuery", { callback_query_id: cb.id }).catch(() => {});
    const [action = "", arg = ""] = (cb.data ?? "").split(":", 2);
    if (role === "owner" && ["ap", "rj", "rm", "rv"].includes(action)) replies = await ownerAction(action, arg, c);
    else if (role === "owner" || (role === "active" && MEMBER_COMMANDS.includes(action))) {
      replies = [{ text: await answer(action, c), keyboard: keyboard(c.dashboardUrl) }];
    }
  } else if (typeof update.message?.text === "string") {
    const [first = "", param = ""] = update.message.text.trim().split(/\s+/);
    const cmd = COMMANDS[first.split("@")[0]!.toLowerCase()] ?? "help";
    if (role === null) {
      if (first === "/start" && param) replies = await join(param, from!, c);
    } else if (role === "pending") {
      replies = [{ text: "Ваш запрос ещё ждёт подтверждения владельца." }];
    } else if (OWNER_ONLY.has(cmd)) {
      replies = role === "owner" ? await ownerAction(cmd, "", c) : [{ text: helpText(false), keyboard: keyboard(c.dashboardUrl) }];
    } else {
      if (role === "owner" && cmd === "help") await setOwnerCommands(c).catch(() => {});
      replies = [{ text: await answer(cmd, c), keyboard: keyboard(c.dashboardUrl) }];
    }
  }
  if (!replies.length) return "ignored";

  // the first reply goes to the sender; a failure there makes Telegram's retry meaningful
  for (const [i, r] of replies.entries()) {
    const send = c.tg.sendMessage(r.to ?? userId, r.text, r.keyboard);
    if (i === 0) await send;
    else await send.catch(() => {}); // e.g. the member never started the bot
  }
  // remembered after the answer went out: a redelivery of this update is then ignored
  if (id !== null) await kvSet(c.db, LAST_UPDATE_KEY, id, c.now);
  return "answered";
}

/** Menu commands: everyone sees the basic ones, the owner's chat also sees the member ones. */
const BASE_MENU = [
  { command: "status", description: "Что происходит сейчас" },
  { command: "today", description: "Итоги дня" },
  { command: "ping", description: "Проверка связи" },
];
async function setOwnerCommands(c: Ctx): Promise<void> {
  await c.tg.call("setMyCommands", {
    scope: { type: "chat", chat_id: c.ownerId },
    commands: [
      ...BASE_MENU,
      { command: "invite", description: "Пригласить участника" },
      { command: "members", description: "Кто имеет доступ" },
      { command: "invites", description: "Неиспользованные приглашения" },
    ],
  });
}
