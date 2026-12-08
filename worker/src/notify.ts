/**
 * After each collector run: decide which alerts and summaries to send, send
 * them, and save each state change only after Telegram accepted the owner's
 * copy (see alerts.ts for why).
 *
 * House alerts (battery low, grid off/on, stale data, the daily
 * summary) also go to approved members, best effort. Technical ones
 * (Deye login, Deye down, D1 errors, API quota) go to the owner only.
 */
import { dataAlerts, failureAlerts, type AlertStates, type CollectStatus, type Outgoing } from "./alerts";
import type { RunOutcome } from "./cron";
import type { Settings } from "./settings";
import { loadDayEnergy } from "./energy";
import { Snapshot, formatStatus, formatToday, startOfLocalDay, zoned } from "./status";
import { dayStats, kvGet, kvSet, latestReading, monthCalls } from "./store";
import type { Telegram } from "./telegram";
import { activeMemberIds } from "./members";

export const SHARED_ALERT_KEYS = new Set(["stale_data", "battery_low", "grid_off", "daily_summary"]);

export const ALERTS_KEY = "alerts";

export function collectStatus(out: RunOutcome): CollectStatus {
  switch (out.kind) {
    case "ok":
      return { kind: "ok" };
    case "auth_rejected":
      return { kind: "auth_rejected", error: out.error };
    case "paused":
      return { kind: "paused", error: out.pause.error };
    case "failed":
      if (out.source === "deye") return { kind: "deye_failed", error: out.error };
      if (out.source === "storage") return { kind: "storage_failed", error: out.error };
      return { kind: "other" };
    default:
      return { kind: "other" };
  }
}

/** The 21:00 summary, once per local day; its state is "daily_summary".detail = that day. */
export function summaryDue(states: AlertStates, now: number, s: Settings): string | null {
  const local = zoned(now, s.timeZone);
  const hour = Number(local.hm.slice(0, 2));
  if (hour !== s.summaryHour) return null;
  return states["daily_summary"]?.detail === local.day ? null : local.day;
}

export interface NotifyResult {
  sent: string[];
  failed: string[];
  memberFailed: number;
}

export async function notify(
  db: D1Database,
  tg: Telegram,
  chatId: number,
  out: RunOutcome,
  s: Settings,
  now: number,
  minuteOfHour: number,
): Promise<NotifyResult> {
  const result: NotifyResult = { sent: [], failed: [], memberFailed: 0 };
  const status = collectStatus(out);

  // Reads may fail too when D1 is down: carry on with what we have.
  let states: AlertStates = {};
  let snap = new Snapshot(null, now, s.timeZone);
  let quota: { used: number; limit: number; month: string } | null = null;
  let members: number[] = [];
  try {
    states = (await kvGet<AlertStates>(db, ALERTS_KEY))?.value ?? {};
    snap = new Snapshot(await latestReading(db), now, s.timeZone);
    const month = new Date(now * 1000).toISOString().slice(0, 7);
    quota = { used: await monthCalls(db, month), limit: s.monthlyQuota, month };
  } catch {
    // reported through the collector status (storage_failed) or the next run
  }
  try {
    members = (await activeMemberIds(db)).filter((id) => id !== chatId);
  } catch {
    // no member list: the owner still gets everything
  }

  const fetchError = status.kind === "deye_failed" ? status.error : null;
  const outgoing: Outgoing[] = [
    ...failureAlerts(status, states, now, s.alerts, quota, minuteOfHour),
    ...dataAlerts(snap, states, s.alerts, fetchError, { reservePercent: s.reservePercent, capacityOverrideKwh: s.capacityOverrideKwh }),
  ];

  const day = summaryDue(states, now, s);
  if (day && snap.hasData) {
    let stats = null;
    const midnight = startOfLocalDay(now, s.timeZone);
    try {
      stats = await dayStats(db, midnight);
    } catch {
      // summary without our own stats
    }
    const energy = await loadDayEnergy(db, snap, midnight, s.capacityOverrideKwh); // null on error: old counters
    outgoing.push({
      key: "daily_summary",
      text: `📋 Сводка за день\n\n${formatToday(snap, stats, energy)}\n\nСейчас:\n${formatStatus(snap, { reservePercent: s.reservePercent, capacityOverrideKwh: s.capacityOverrideKwh, staleMinutes: s.alerts.staleMinutes })}`,
      state: { active: false, since: null, lastSent: now, detail: day },
    });
  }

  let changed = false;
  for (const o of outgoing) {
    if (o.text !== null) {
      try {
        await tg.sendMessage(chatId, o.text);
        result.sent.push(o.key);
      } catch {
        result.failed.push(o.key);
        continue; // state not saved: the next run tries again
      }
      if (SHARED_ALERT_KEYS.has(o.key)) {
        for (const id of members) {
          // a member who blocked the bot must not stop the others or the state
          await tg.sendMessage(id, o.text).catch(() => result.memberFailed++);
        }
      }
    }
    states[o.key] = o.state;
    changed = true;
  }
  if (changed) {
    try {
      await kvSet(db, ALERTS_KEY, states, now);
    } catch {
      // D1 down: d1_error is limited to one message per hour by the rule itself
    }
  }
  return result;
}
