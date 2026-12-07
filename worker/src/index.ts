/**
 * solar-monitor on Cloudflare Workers.
 *
 * scheduled: collector (every 5 minutes), alerts and the daily summary to
 *   Telegram, daily cleanup of old raw JSON.
 * fetch: /health, POST /telegram (bot webhook), /app (dashboard, stage 3).
 * Logs are one JSON line per event and never contain secrets or tokens.
 */
import "./env";
import { handleUpdate, SECRET_HEADER, secretMatches } from "./bot";
import { runCollector } from "./cron";
import { notify } from "./notify";
import { loadSettings, telegramConfig } from "./settings";
import { Telegram } from "./telegram";
import { purgeOldRaw } from "./store";
import { nowSeconds } from "./util";

export { missingSecrets } from "./cron";

/** Run the raw-JSON cleanup once a day, in the 03:00 UTC cron run. */
export function isCleanupRun(scheduledTimeMs: number): boolean {
  const d = new Date(scheduledTimeMs);
  return d.getUTCHours() === 3 && d.getUTCMinutes() < 5;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "solar-monitor" });
    }
    if (url.pathname === "/telegram" && request.method === "POST") {
      return telegramWebhook(request, env, url);
    }
    if (url.pathname === "/app") {
      // placeholder until the Mini App (stage 3)
      return new Response("<!doctype html><meta charset=utf-8><title>Дашборд</title><p>Дашборд появится на этапе 3.</p>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const started = Date.now();
    try {
      const out = await runCollector(env, nowSeconds);
      switch (out.kind) {
        case "skipped": // do not call Deye with half a configuration
          console.error(JSON.stringify({ event: "collect_skipped", missing_secrets: out.missing }));
          break;
        case "paused":
          console.warn(JSON.stringify({ event: "collect_paused", reason: out.pause.reason }));
          break;
        case "ok":
          console.log(JSON.stringify({
            event: "collect",
            stations: out.result.stations,
            new_readings: out.result.newReadings,
            api_calls: out.result.apiCalls,
            inventory_refreshed: out.result.inventoryRefreshed,
            ms: Date.now() - started,
          }));
          break;
        case "auth_rejected":
          console.error(JSON.stringify({ event: "deye_login_rejected_paused", error: out.error, api_calls: out.apiCalls }));
          break;
        case "failed":
          console.error(JSON.stringify({ event: "collect_failed", error: out.error, api_calls: out.apiCalls }));
          break;
      }
      const tg = telegramConfig(env as unknown as Record<string, unknown>);
      if (tg) {
        const settings = loadSettings(env as unknown as Record<string, unknown>);
        const minute = new Date(controller.scheduledTime).getUTCMinutes();
        const n = await notify(env.DB, new Telegram(tg.token), tg.chatId, out, settings, nowSeconds(), minute);
        if (n.sent.length || n.failed.length) {
          console.log(JSON.stringify({ event: "notify", sent: n.sent, failed: n.failed }));
        }
      }
      if (out.kind === "failed") throw new Error("collect failed"); // mark the cron run as failed in the dashboard
    } finally {
      if (isCleanupRun(controller.scheduledTime)) {
        const cleared = await purgeOldRaw(env.DB, nowSeconds());
        console.log(JSON.stringify({ event: "cleanup", raw_cleared: cleared }));
      }
    }
  },
} satisfies ExportedHandler<Env>;

async function telegramWebhook(request: Request, env: Env, url: URL): Promise<Response> {
  const e = env as unknown as Record<string, unknown>;
  const tg = telegramConfig(e);
  const secret = env.TELEGRAM_WEBHOOK_SECRET ?? "";
  if (!tg || !(await secretMatches(request.headers.get(SECRET_HEADER), secret))) {
    return new Response("Unauthorized", { status: 401 });
  }
  let update: unknown;
  try {
    update = await request.json();
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  try {
    const result = await handleUpdate(update as Parameters<typeof handleUpdate>[0], {
      db: env.DB,
      tg: new Telegram(tg.token),
      chatId: tg.chatId,
      settings: loadSettings(e),
      now: nowSeconds(),
      dashboardUrl: `${url.origin}/app`,
    });
    console.log(JSON.stringify({ event: "telegram_update", result }));
  } catch (err) {
    // answer 200 anyway: a retry storm from Telegram would not help
    console.error(JSON.stringify({ event: "telegram_update_failed", error: err instanceof Error ? err.message : "unknown" }));
  }
  return new Response("ok");
}
