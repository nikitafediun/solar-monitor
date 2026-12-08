/**
 * Minimal Telegram Bot API client. The bot token is part of the API URL, so
 * URLs are never logged; errors carry only the HTTP status and Telegram's
 * description.
 */
export interface InlineButton {
  text: string;
  callback_data?: string;
  web_app?: { url: string };
}
export type InlineKeyboard = { inline_keyboard: InlineButton[][] };

export interface TelegramOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class TelegramError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelegramError";
  }
}

export class Telegram {
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly token: string,
    opts: TelegramOptions = {},
  ) {
    this.fetchFn = opts.fetch ?? ((i, init) => fetch(i, init));
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  async call(method: string, body: Record<string, unknown>): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchFn(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new TelegramError(`${method}: network error (${(err as Error).name})`);
    }
    let data: { ok?: boolean; result?: unknown; description?: string } = {};
    try {
      data = await res.json();
    } catch {
      // keep the empty object: reported below
    }
    if (!res.ok || data.ok !== true) {
      throw new TelegramError(`${method}: HTTP ${res.status} ${data.description ?? ""}`.trim());
    }
    return data.result;
  }

  /** `html`: the text is Telegram HTML (already escaped by the caller). */
  async sendMessage(chatId: number, text: string, keyboard?: InlineKeyboard, html = false): Promise<void> {
    await this.call("sendMessage", {
      chat_id: chatId,
      text,
      ...(html ? { parse_mode: "HTML" } : {}),
      ...(keyboard ? { reply_markup: keyboard } : {}),
    });
  }
}
