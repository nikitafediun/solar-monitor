/**
 * Alert rules (data alerts ported from src/solar_monitor/alerts.py, plus
 * failure alerts and the daily summary).
 *
 * Every rule is a pure function: it reads the stored states and returns
 * messages, each with the state change that goes with it. The caller saves
 * a change only after Telegram accepted its message (silent changes are
 * saved at once). So a cron run that is repeated, or that fails half-way,
 * never sends the same message twice, and a message that failed to send is
 * tried again by the next run.
 *
 * Data alerts:
 * - battery_low: SOC below the threshold; reminder every REPEAT; clears at
 *   threshold + margin (no flapping).
 * - grid_off: relay "Break". One message when lost, one when back (with the
 *   outage length). The very first observation is stored silently.
 * - stale_data: newest cloud timestamp older than STALE minutes; reminder
 *   every REPEAT. While data is stale, battery and grid are not judged.
 * Failure alerts (one message each, and "снова работает" on recovery):
 * - deye_down: Deye failed in DEYE_DOWN_RUNS cron runs in a row (one flaky
 *   run is not worth a message; the next run retries anyway).
 * - deye_auth: login refused, collector paused.
 * - quota_80: this month's Deye calls above 80 % of the monthly quota.
 * - d1_error: writing to D1 failed. The state itself lives in D1, so when it
 *   cannot be saved the message is limited to the run at minute 0 (hourly).
 */
import { drainHours, fmtDuration, type Snapshot, type StatusOptions } from "./status";

/** "\n⏳ Хватит примерно на …" when the battery drains, else "". */
function runtimeNote(snap: Snapshot, o: StatusOptions, prefix: string): string {
  const h = drainHours(snap, o);
  return h === null ? "" : `${prefix}${fmtDuration(h * 3600)} (при неизменной нагрузке)`;
}

export interface AlertState {
  active: boolean;
  since: number | null;
  lastSent: number | null;
  detail?: string | null;
  count?: number;
}
export type AlertStates = Record<string, AlertState>;

export interface Outgoing {
  key: string;
  text: string | null; // null: state change only, nothing to send
  state: AlertState;
}

export interface AlertSettings {
  batteryLowPercent: number;
  batteryRecoverMargin: number;
  staleMinutes: number;
  repeatMinutes: number;
  deyeDownRuns: number;
  quotaWarnShare: number;
}

export const DEFAULT_ALERTS: AlertSettings = {
  batteryLowPercent: 30,
  batteryRecoverMargin: 5,
  staleMinutes: 20,
  repeatMinutes: 60,
  deyeDownRuns: 2,
  quotaWarnShare: 0.8,
};

const off = (now: number): AlertState => ({ active: false, since: null, lastSent: now });
const due = (st: AlertState | undefined, now: number, s: AlertSettings) =>
  !st?.lastSent || now - st.lastSent >= s.repeatMinutes * 60;

// ----- data alerts ----------------------------------------------------------

export function dataAlerts(
  snap: Snapshot,
  states: AlertStates,
  s: AlertSettings,
  fetchError: string | null = null,
  runtime: StatusOptions = { reservePercent: 20 },
): Outgoing[] {
  if (!snap.hasData) return [];
  const out = stale(snap, states, s, fetchError);
  const staleNow = out.length ? out[0]!.state.active : Boolean(states["stale_data"]?.active);
  if (staleNow) return out;
  return [...out, ...battery(snap, states, s, runtime), ...grid(snap, states, runtime)];
}

function stale(snap: Snapshot, states: AlertStates, s: AlertSettings, fetchError: string | null): Outgoing[] {
  const now = snap.now;
  const age = snap.ageSeconds;
  const st = states["stale_data"];
  const active = Boolean(st?.active);
  if (age !== null && age > s.staleMinutes * 60) {
    if (active && !due(st, now, s)) return [];
    let text = `${active ? "Напоминание: нет" : "Нет"} новых данных уже ${fmtDuration(age)}. Возможно, на станции нет интернета (или выключен логгер).`;
    if (fetchError) text += `\nОблако Deye тоже не отвечает: ${fetchError}`;
    return [{
      key: "stale_data",
      text: `📡 ${text}`,
      state: { active: true, since: active ? st!.since : now - age, lastSent: now },
    }];
  }
  if (active) {
    return [{
      key: "stale_data",
      text: `✅ Данные снова поступают (перерыв около ${fmtDuration(now - (st!.since ?? now))}).`,
      state: off(now),
    }];
  }
  return [];
}

function battery(snap: Snapshot, states: AlertStates, s: AlertSettings, runtime: StatusOptions): Outgoing[] {
  const soc = snap.batterySoc;
  const now = snap.now;
  if (soc === null) return [];
  const st = states["battery_low"];
  const active = Boolean(st?.active);
  if (soc < s.batteryLowPercent) {
    if (active && !due(st, now, s)) return [];
    return [{
      key: "battery_low",
      text:
        `🪫 ${active ? "Напоминание: заряд" : "Заряд"} батареи ${soc.toFixed(0)}%, ниже порога ${s.batteryLowPercent.toFixed(0)}%.` +
        runtimeNote(snap, runtime, "\n⏳ Хватит примерно на "),
      state: { active: true, since: active ? st!.since : now, lastSent: now, detail: soc.toFixed(0) },
    }];
  }
  if (active && soc >= s.batteryLowPercent + s.batteryRecoverMargin) {
    return [{ key: "battery_low", text: `✅ Заряд батареи восстановился: ${soc.toFixed(0)}%.`, state: off(now) }];
  }
  return [];
}

function grid(snap: Snapshot, states: AlertStates, runtime: StatusOptions): Outgoing[] {
  const on = snap.gridOn;
  const now = snap.now;
  if (on === null) return [];
  const st = states["grid_off"];
  const relay = snap.gridRelay;
  if (!st) {
    // first observation: remember silently
    return [{ key: "grid_off", text: null, state: { active: !on, since: on ? null : now, lastSent: null, detail: relay } }];
  }
  if (!on && !st.active) {
    return [{
      key: "grid_off",
      text:
        "⚡ Сеть пропала. Дом работает от батареи и солнца." +
        (snap.batterySoc === null ? "" : `\n🔋 ${snap.batterySoc.toFixed(0)}%`) +
        (snap.batterySoc === null ? "" : runtimeNote(snap, runtime, ", хватит примерно на ")),
      state: { active: true, since: now, lastSent: now, detail: relay },
    }];
  }
  if (on && st.active) {
    let text = "✅ Сеть вернулась.";
    if (st.since) text += ` Её не было ${fmtDuration(now - st.since)}.`;
    if (snap.batterySoc !== null) text += `\n🔋 Батарея: ${snap.batterySoc.toFixed(0)}%`;
    return [{ key: "grid_off", text, state: { ...off(now), detail: relay } }];
  }
  return [];
}

// ----- failure alerts ---------------------------------------------------------

/** What the collector run looked like, from the alerts' point of view. */
export type CollectStatus =
  | { kind: "ok" }
  | { kind: "auth_rejected" | "paused"; error?: string }
  | { kind: "deye_failed"; error: string }
  | { kind: "storage_failed"; error: string }
  | { kind: "other" }; // skipped (secrets missing) or an unexpected bug: no alert

export function failureAlerts(
  status: CollectStatus,
  states: AlertStates,
  now: number,
  s: AlertSettings,
  quota: { used: number; limit: number; month: string } | null,
  minuteOfHour: number,
): Outgoing[] {
  const out: Outgoing[] = [];

  // Deye login refused
  const auth = states["deye_auth"];
  if (status.kind === "auth_rejected" || status.kind === "paused") {
    if (!auth?.active) {
      out.push({
        key: "deye_auth",
        text:
          "⛔ Сбой: Deye отклонил вход (неверный пароль или секрет). Сбор данных на паузе, " +
          "чтобы Deye не заблокировал аккаунт.\nЧто делать: README, раздел «If Deye rejects the login»." +
          (status.error ? `\nОтвет Deye: ${status.error}` : ""),
        state: { active: true, since: now, lastSent: now },
      });
    }
  } else if (status.kind === "ok" && auth?.active) {
    out.push({ key: "deye_auth", text: "✅ Вход в Deye снова работает, сбор данных идёт.", state: off(now) });
  }

  // Deye not answering
  const down = states["deye_down"];
  if (status.kind === "deye_failed") {
    const count = (down?.count ?? 0) + 1;
    if (!down?.active && count >= s.deyeDownRuns) {
      out.push({
        key: "deye_down",
        text: `⛔ Сбой: облако Deye не отвечает (${count} запуска подряд). Ошибка: ${status.error}`,
        state: { active: true, since: down?.since ?? now, lastSent: now, count },
      });
    } else {
      out.push({ key: "deye_down", text: null, state: { ...(down ?? off(now)), since: down?.since ?? now, count } });
    }
  } else if (status.kind === "ok" && down) {
    if (down.active) {
      out.push({
        key: "deye_down",
        text: `✅ Deye снова работает (сбой длился около ${fmtDuration(now - (down.since ?? now))}).`,
        state: { ...off(now), count: 0 },
      });
    } else if (down.count) {
      out.push({ key: "deye_down", text: null, state: { ...off(now), count: 0 } });
    }
  }

  // D1 write failed
  const d1 = states["d1_error"];
  if (status.kind === "storage_failed") {
    if (!d1?.active && minuteOfHour < 5) {
      out.push({
        key: "d1_error",
        text: `⛔ Сбой: не удалось записать данные в базу D1. Ошибка: ${status.error}`,
        state: { active: true, since: now, lastSent: now },
      });
    }
  } else if (status.kind === "ok" && d1?.active) {
    out.push({ key: "d1_error", text: "✅ Запись в базу D1 снова работает.", state: off(now) });
  }

  // monthly quota
  if (quota) {
    const q = states["quota_80"];
    const over = quota.used > quota.limit * s.quotaWarnShare;
    if (over && !(q?.active && q.detail === quota.month)) {
      out.push({
        key: "quota_80",
        text:
          `⚠️ Использовано ${Math.round((quota.used / quota.limit) * 100)}% месячного лимита вызовов Deye ` +
          `(${quota.used} из ${quota.limit}). Стоит реже опрашивать или проверить, кто тратит вызовы.`,
        state: { active: true, since: now, lastSent: now, detail: quota.month },
      });
    } else if (!over && q?.active) {
      out.push({ key: "quota_80", text: "✅ Расход вызовов Deye снова ниже 80% лимита.", state: off(now) });
    }
  }
  return out;
}
