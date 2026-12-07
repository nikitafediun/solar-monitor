/**
 * Read-only Deye Cloud OpenAPI client (port of src/solar_monitor/deye_client.py).
 *
 * Only monitoring endpoints in READ_ONLY_PATHS can be called. Control
 * endpoints (/order/..., /strategy/...) are refused before any request,
 * because this system powers a real house.
 */
import type { Json } from "./parse";
import { sha256Hex } from "./util";

export const TOKEN_PATH = "/v1.0/account/token";
export const READ_ONLY_PATHS = new Set([
  TOKEN_PATH,
  "/v1.0/station/list",
  "/v1.0/station/device",
  "/v1.0/station/latest",
  "/v1.0/device/latest",
]);
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
export const DEVICE_LATEST_BATCH = 10; // documented maximum serials per call
const DEFAULT_TOKEN_LIFETIME = 3600; // seconds, if expiresIn is missing

export class DeyeApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "DeyeApiError";
  }
}

/** The token request was answered but refused: wrong password, e-mail, appId or appSecret. */
export class DeyeAuthError extends DeyeApiError {
  constructor(message: string, status?: number, code?: string) {
    super(message, status, code);
    this.name = "DeyeAuthError";
  }
}

export interface CachedToken {
  token: string;
  expiresAt: number; // unix seconds
}

export interface TokenStore {
  load(): Promise<CachedToken | null>;
  save(token: CachedToken): Promise<void>;
}

export interface DeyeCredentials {
  baseUrl: string;
  appId: string;
  appSecret: string;
  email: string;
  password: string; // plain; only its SHA-256 is sent, as the API requires
}

export interface DeyeClientOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number; // unix seconds
  tokenStore?: TokenStore;
  /** Inside one cron run: at most this many retries, the next run is the real retry. */
  maxRetries?: number;
  backoffMs?: number;
  timeoutMs?: number;
  tokenRefreshMarginSeconds?: number;
}

export class DeyeClient {
  /** Every HTTP attempt, by path (token requests and retries included). */
  readonly calls = new Map<string, number>();
  private token: CachedToken | null = null;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly store: TokenStore | undefined;
  private readonly maxRetries: number;
  private readonly backoffMs: number;
  private readonly timeoutMs: number;
  private readonly margin: number;

  constructor(
    private readonly creds: DeyeCredentials,
    opts: DeyeClientOptions = {},
  ) {
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.store = opts.tokenStore;
    this.maxRetries = opts.maxRetries ?? 2;
    this.backoffMs = opts.backoffMs ?? 2000;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.margin = opts.tokenRefreshMarginSeconds ?? 3600;
  }

  get totalCalls(): number {
    let sum = 0;
    for (const n of this.calls.values()) sum += n;
    return sum;
  }

  // ----- token -------------------------------------------------------

  private valid(t: CachedToken | null): t is CachedToken {
    return t !== null && this.now() < t.expiresAt - this.margin;
  }

  async getToken(): Promise<string> {
    if (this.valid(this.token)) return this.token.token;
    if (this.store) {
      const stored = await this.store.load();
      if (this.valid(stored)) {
        this.token = stored;
        return stored.token;
      }
    }
    let data: Json;
    try {
      data = await this.post(
        TOKEN_PATH,
        {
          appSecret: this.creds.appSecret,
          email: this.creds.email,
          password: await sha256Hex(this.creds.password),
        },
        { appId: this.creds.appId },
        false,
      );
    } catch (err) {
      // An API-level refusal (or a 4xx other than 429) means the credentials are wrong.
      // Network errors and 5xx stay DeyeApiError: those are worth retrying later.
      if (
        err instanceof DeyeApiError &&
        (err.code !== undefined || (err.status !== undefined && err.status >= 400 && err.status < 500 && err.status !== 429))
      ) {
        throw new DeyeAuthError(err.message, err.status, err.code);
      }
      throw err;
    }
    const token = data["accessToken"];
    if (typeof token !== "string" || token === "") {
      throw new DeyeApiError("token response has no accessToken", undefined, String(data["code"] ?? ""));
    }
    const lifetime = Number(data["expiresIn"]);
    const fresh: CachedToken = {
      token,
      expiresAt: this.now() + (Number.isFinite(lifetime) && lifetime > 0 ? lifetime : DEFAULT_TOKEN_LIFETIME),
    };
    this.token = fresh;
    if (this.store) await this.store.save(fresh);
    return token;
  }

  invalidateToken(): void {
    this.token = null;
  }

  // ----- HTTP --------------------------------------------------------

  private count(path: string): void {
    this.calls.set(path, (this.calls.get(path) ?? 0) + 1);
  }

  private delay(attempt: number, retryAfter: string | null): number {
    if (retryAfter && /^\d+$/.test(retryAfter.trim())) return Math.min(Number(retryAfter) * 1000, 30_000);
    return Math.min(this.backoffMs * 2 ** attempt, 30_000);
  }

  async post(path: string, body: Json, params?: Record<string, string>, auth = true): Promise<Json> {
    if (!READ_ONLY_PATHS.has(path)) {
      throw new Error(`refusing to call ${path}: not a read-only monitoring endpoint`);
    }
    const url = new URL(this.creds.baseUrl.replace(/\/+$/, "") + path);
    for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);

    let reauthed = false;
    let attempt = 0;
    for (;;) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (auth) headers["authorization"] = `Bearer ${await this.getToken()}`;
      this.count(path);

      let res: Response;
      try {
        res = await this.fetchFn(url.toString(), {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (attempt >= this.maxRetries) {
          throw new DeyeApiError(`${path}: network error after ${attempt + 1} attempts (${(err as Error).name})`);
        }
        await this.sleep(this.delay(attempt, null));
        attempt++;
        continue;
      }

      if (RETRY_STATUSES.has(res.status)) {
        if (attempt >= this.maxRetries) {
          throw new DeyeApiError(`${path}: HTTP ${res.status} after ${attempt + 1} attempts`, res.status);
        }
        await this.sleep(this.delay(attempt, res.headers.get("retry-after")));
        attempt++;
        continue;
      }
      if (res.status === 401 && auth && !reauthed) {
        this.invalidateToken();
        if (this.store) await this.store.save({ token: "", expiresAt: 0 });
        reauthed = true;
        continue;
      }
      if (res.status >= 400) throw new DeyeApiError(`${path}: HTTP ${res.status}`, res.status);

      let data: unknown;
      try {
        data = await res.json();
      } catch {
        throw new DeyeApiError(`${path}: response is not JSON`, res.status);
      }
      if (!data || typeof data !== "object" || (data as Json)["success"] !== true) {
        const d = (data ?? {}) as Json;
        throw new DeyeApiError(`${path}: API error code=${String(d["code"])} msg=${String(d["msg"])}`, res.status,
          d["code"] === undefined ? undefined : String(d["code"]));
      }
      return data as Json;
    }
  }

  // ----- endpoints ---------------------------------------------------

  async listStations(pageSize = 20): Promise<Json[]> {
    return this.paged("/v1.0/station/list", {}, "stationList", pageSize);
  }

  async listDevices(stationIds: number[], pageSize = 200): Promise<Json[]> {
    return this.paged("/v1.0/station/device", { stationIds }, "deviceListItems", pageSize);
  }

  async stationLatest(stationId: number): Promise<Json> {
    return this.post("/v1.0/station/latest", { stationId });
  }

  async deviceLatest(serials: string[]): Promise<Json[]> {
    const items: Json[] = [];
    for (let i = 0; i < serials.length; i += DEVICE_LATEST_BATCH) {
      const data = await this.post("/v1.0/device/latest", { deviceList: serials.slice(i, i + DEVICE_LATEST_BATCH) });
      const list = data["deviceDataList"];
      if (Array.isArray(list)) items.push(...(list as Json[]));
    }
    return items;
  }

  private async paged(path: string, body: Json, key: string, pageSize: number): Promise<Json[]> {
    const items: Json[] = [];
    for (let page = 1; ; page++) {
      const data = await this.post(path, { ...body, page, size: pageSize });
      const batch = Array.isArray(data[key]) ? (data[key] as Json[]) : [];
      items.push(...batch);
      const total = data["total"];
      if (batch.length === 0 || batch.length < pageSize || (typeof total === "number" && items.length >= total)) {
        return items;
      }
    }
  }
}
