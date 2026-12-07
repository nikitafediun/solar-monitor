/**
 * solar-monitor on Cloudflare Workers.
 *
 * scheduled: collector (every 5 minutes) + daily cleanup of old raw JSON.
 * fetch: /health for now; Telegram webhook and dashboard come in later stages.
 * Logs are one JSON line per event and never contain secrets or tokens.
 */
import "./env";
import { runCollector } from "./cron";
import { purgeOldRaw } from "./store";
import { nowSeconds } from "./util";

export { missingSecrets } from "./cron";

/** Run the raw-JSON cleanup once a day, in the 03:00 UTC cron run. */
export function isCleanupRun(scheduledTimeMs: number): boolean {
  const d = new Date(scheduledTimeMs);
  return d.getUTCHours() === 3 && d.getUTCMinutes() < 5;
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "solar-monitor" });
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
          throw new Error("collect failed"); // mark the cron run as failed in the dashboard
      }
    } finally {
      if (isCleanupRun(controller.scheduledTime)) {
        const cleared = await purgeOldRaw(env.DB, nowSeconds());
        console.log(JSON.stringify({ event: "cleanup", raw_cleared: cleared }));
      }
    }
  },
} satisfies ExportedHandler<Env>;
