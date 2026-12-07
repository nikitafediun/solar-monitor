/**
 * Secrets set with `wrangler secret put`. `wrangler types` only knows the
 * bindings and plain vars in wrangler.jsonc, so the secret names are declared
 * here. Values never appear in git, logs or responses.
 */
declare global {
  interface Env {
    DEYE_APP_ID: string;
    DEYE_APP_SECRET: string;
    DEYE_EMAIL: string;
    DEYE_PASSWORD: string;
  }
}

export {};
