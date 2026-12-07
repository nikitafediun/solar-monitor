/** Plain settings from wrangler.jsonc vars and the Telegram secrets. */
import { DEFAULT_ALERTS, type AlertSettings } from "./alerts";

export interface Settings {
  timeZone: string;
  reservePercent: number;
  capacityOverrideKwh: number | null;
  summaryHour: number;
  monthlyQuota: number;
  alerts: AlertSettings;
}

const num = (v: unknown, fallback: number): number => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
};

export function loadSettings(env: Record<string, unknown>): Settings {
  const capacity = num(env["BATTERY_CAPACITY_KWH"], 0);
  return {
    timeZone: typeof env["TIMEZONE"] === "string" && env["TIMEZONE"] ? (env["TIMEZONE"] as string) : "UTC",
    reservePercent: num(env["BATTERY_RESERVE_PERCENT"], 20),
    capacityOverrideKwh: capacity > 0 ? capacity : null,
    summaryHour: num(env["DAILY_SUMMARY_HOUR"], 21),
    monthlyQuota: num(env["DEYE_MONTHLY_QUOTA"], 100_000),
    alerts: {
      ...DEFAULT_ALERTS,
      batteryLowPercent: num(env["BATTERY_ALERT_PERCENT"], DEFAULT_ALERTS.batteryLowPercent),
      staleMinutes: num(env["STALE_DATA_MINUTES"], DEFAULT_ALERTS.staleMinutes),
    },
  };
}

/** The owner's chat id, or null if the Telegram secrets are not set (alerts are then off). */
export function telegramConfig(env: Record<string, unknown>): { token: string; chatId: number } | null {
  const token = env["TELEGRAM_BOT_TOKEN"];
  const chat = Number(env["TELEGRAM_ALLOWED_CHAT_ID"]);
  if (typeof token !== "string" || token.trim() === "" || !Number.isSafeInteger(chat)) return null;
  return { token: token.trim(), chatId: chat };
}
