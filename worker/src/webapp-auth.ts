/**
 * Check a Telegram Mini App's initData (core.telegram.org/bots/webapps,
 * "Validating data received via the Mini App"):
 *
 *   data_check_string = every field except `hash`, as "key=value", sorted by
 *                       key, joined with "\n" (values URL-decoded)
 *   secret_key        = HMAC_SHA256(key = "WebAppData", message = bot_token)
 *   valid             = hex(HMAC_SHA256(key = secret_key, data_check_string)) == hash
 *
 * Then auth_date must be recent. The result is the Telegram user id of the
 * person who opened the app; the caller decides whether that person has
 * access (owner or approved member, see members.ts).
 */
export const INIT_DATA_MAX_AGE_SECONDS = 24 * 3600;

export type AuthResult = { ok: true; userId: number } | { ok: false; reason: string };

const enc = new TextEncoder();

async function hmac(key: ArrayBuffer | Uint8Array, message: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(message));
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function checkInitData(
  initData: string,
  botToken: string,
  now: number,
  maxAge = INIT_DATA_MAX_AGE_SECONDS,
): Promise<AuthResult> {
  if (!initData || !botToken) return { ok: false, reason: "no init data" };
  const params = new URLSearchParams(initData);
  const given = hexToBytes(params.get("hash") ?? "");
  if (!given) return { ok: false, reason: "no hash" };
  params.delete("hash");

  const checkString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = await hmac(enc.encode("WebAppData"), botToken);
  const expected = await hmac(secret, checkString);
  if (!crypto.subtle.timingSafeEqual(expected, given)) return { ok: false, reason: "bad signature" };

  const authDate = Number(params.get("auth_date"));
  if (!Number.isFinite(authDate) || now - authDate > maxAge || authDate - now > 300) {
    return { ok: false, reason: "expired" };
  }
  let userId: unknown;
  try {
    userId = (JSON.parse(params.get("user") ?? "null") as { id?: unknown } | null)?.id;
  } catch {
    return { ok: false, reason: "bad user" };
  }
  if (typeof userId !== "number" || !Number.isSafeInteger(userId)) return { ok: false, reason: "bad user" };
  return { ok: true, userId };
}
