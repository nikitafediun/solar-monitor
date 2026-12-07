/**
 * Telegram webhook: commands /status, /today, /ping (+ /start, /help) and
 * inline buttons under every answer.
 *
 * Security, in this order:
 * 1. The X-Telegram-Bot-Api-Secret-Token header must equal
 *    TELEGRAM_WEBHOOK_SECRET (constant-time compare), else 401.
 * 2. Only the owner's chat id is answered; everything else gets an empty 200
 *    (so Telegram does not retry it) and no reply.
 * 3. update_id is remembered: a redelivered update is ignored, so a retry
 *    by Telegram never produces a second answer.
 */
import type { Settings } from "./settings";
import { Snapshot, batteryLines, fmtAge, formatStatus, formatToday, startOfLocalDay, type StatusOptions } from "./status";
import { apiCallsSince, dayStats, hourlySoc, kvGet, kvSet, latestReading } from "./store";
import type { InlineKeyboard, Telegram } from "./telegram";
import { utcDay } from "./util";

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

interface Ctx {
  db: D1Database;
  tg: Telegram;
  chatId: number;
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
    case "today":
      return formatToday(snap, await dayStats(c.db, startOfLocalDay(c.now, c.settings.timeZone)));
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
      return [
        "Команды:",
        "/status — что происходит сейчас",
        "/today — итоги дня",
        "/ping — проверка, что бот и сбор данных работают",
        "Или кнопки ниже.",
      ].join("\n");
  }
}

const COMMANDS: Record<string, string> = {
  "/status": "status",
  "/today": "today",
  "/ping": "ping",
  "/start": "help",
  "/help": "help",
};

type Update = {
  update_id?: number;
  message?: { chat?: { id?: number }; text?: string };
  callback_query?: { id?: string; data?: string; message?: { chat?: { id?: number } } };
};

/** Handle one webhook update. Returns what happened, for logs and tests. */
export async function handleUpdate(update: Update, c: Ctx): Promise<"answered" | "ignored" | "duplicate"> {
  const chat = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id;
  if (chat !== c.chatId) return "ignored";

  const id = typeof update.update_id === "number" ? update.update_id : null;
  if (id !== null) {
    const last = await kvGet<number>(c.db, LAST_UPDATE_KEY);
    if (last && id <= last.value) return "duplicate";
  }

  let cmd: string | null = null;
  if (update.callback_query) {
    cmd = update.callback_query.data ?? null;
    // stop the button's loading spinner; failure here is harmless
    await c.tg.call("answerCallbackQuery", { callback_query_id: update.callback_query.id }).catch(() => {});
  } else if (typeof update.message?.text === "string") {
    const word = update.message.text.trim().split(/\s+/)[0]!.split("@")[0]!.toLowerCase();
    cmd = COMMANDS[word] ?? "help";
  }
  if (!cmd) return "ignored";
  await c.tg.sendMessage(c.chatId, await answer(cmd, c), keyboard(c.dashboardUrl));
  // remembered after the answer went out: a redelivery of this update is then ignored
  if (id !== null) await kvSet(c.db, LAST_UPDATE_KEY, id, c.now);
  return "answered";
}
