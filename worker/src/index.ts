/**
 * solar-monitor on Cloudflare Workers.
 *
 * scheduled: collector (every 5 minutes) + daily cleanup of old raw JSON.
 * fetch: /health for now; Telegram webhook and dashboard come in later stages.
 * Logs are one JSON line per event and never contain secrets or tokens.
 */
import "./env";
import { collectOnce, makeClient } from "./collector";
import { purgeOldRaw } from "./store";
import { nowSeconds } from "./util";

const REQUIRED_SECRETS = ["DEYE_APP_ID", "DEYE_APP_SECRET", "DEYE_EMAIL", "DEYE_PASSWORD"] as const;

/** Names (never values) of required secrets that are not set. */
export function missingSecrets(env: Partial<Record<string, unknown>>): string[] {
  return REQUIRED_SECRETS.filter((name) => typeof env[name] !== "string" || (env[name] as string).trim() === "");
}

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
    const missing = missingSecrets(env as unknown as Record<string, unknown>);
    if (missing.length) {
      // do not call Deye with half a configuration
      console.error(JSON.stringify({ event: "collect_skipped", missing_secrets: missing }));
      return;
    }
    const client = makeClient(env, nowSeconds);
    try {
      const r = await collectOnce(env.DB, client, nowSeconds);
      console.log(JSON.stringify({
        event: "collect",
        stations: r.stations,
        new_readings: r.newReadings,
        api_calls: r.apiCalls,
        inventory_refreshed: r.inventoryRefreshed,
        ms: Date.now() - started,
      }));
    } catch (err) {
      console.error(JSON.stringify({
        event: "collect_failed",
        error: err instanceof Error ? err.message : "unknown error",
        api_calls: client.totalCalls,
      }));
      throw err; // mark the cron run as failed in the dashboard
    } finally {
      if (isCleanupRun(controller.scheduledTime)) {
        const cleared = await purgeOldRaw(env.DB, nowSeconds());
        console.log(JSON.stringify({ event: "cleanup", raw_cleared: cleared }));
      }
    }
  },
} satisfies ExportedHandler<Env>;
