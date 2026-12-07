/**
 * One cron run of the collector, with the safety stops around it.
 *
 * Deye locks an account after a few wrong passwords, so a rejected login
 * must not be retried every 5 minutes. On DeyeAuthError the run stores the
 * `collect_paused` flag in D1 and every later run returns before calling
 * Deye. The owner fixes the secret and removes the flag by hand (see README).
 */
import { collectOnce, makeClient, type CycleResult } from "./collector";
import { DeyeApiError, DeyeAuthError, type DeyeClientOptions } from "./deye";
import { kvGet, kvSet } from "./store";

export const PAUSE_KEY = "collect_paused";

export interface PauseInfo {
  reason: string;
  error?: string;
}

const REQUIRED_SECRETS = ["DEYE_APP_ID", "DEYE_APP_SECRET", "DEYE_EMAIL", "DEYE_PASSWORD"] as const;

/** Names (never values) of required secrets that are missing or empty. */
export function missingSecrets(env: Record<string, unknown>): string[] {
  return REQUIRED_SECRETS.filter((k) => typeof env[k] !== "string" || (env[k] as string).trim() === "");
}

export type RunOutcome =
  | { kind: "skipped"; missing: string[] }
  | { kind: "paused"; pause: PauseInfo }
  | { kind: "ok"; result: CycleResult }
  | { kind: "auth_rejected"; error: string; apiCalls: number }
  | { kind: "failed"; error: string; apiCalls: number; source: "deye" | "storage" | "other" };

export async function runCollector(
  env: Env,
  now: () => number,
  clientOpts: DeyeClientOptions = {},
): Promise<RunOutcome> {
  const missing = missingSecrets(env as unknown as Record<string, unknown>);
  if (missing.length) return { kind: "skipped", missing };

  const pause = await kvGet<PauseInfo>(env.DB, PAUSE_KEY);
  if (pause) return { kind: "paused", pause: pause.value };

  const client = makeClient(env, now, clientOpts);
  try {
    return { kind: "ok", result: await collectOnce(env.DB, client, now) };
  } catch (err) {
    const error = err instanceof Error ? err.message : "unknown error";
    if (err instanceof DeyeAuthError) {
      await kvSet(env.DB, PAUSE_KEY, { reason: "deye_login_rejected", error } satisfies PauseInfo, now());
      return { kind: "auth_rejected", error, apiCalls: client.totalCalls };
    }
    const source = err instanceof DeyeApiError ? "deye" : /\bD1|SQLITE/i.test(error) ? "storage" : "other";
    return { kind: "failed", error, apiCalls: client.totalCalls, source };
  }
}
