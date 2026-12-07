import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  // Read the D1 migrations in Node and hand them to the tests as a binding.
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // fake Telegram secrets for the webhook tests (never real values)
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            TELEGRAM_BOT_TOKEN: "TEST",
            TELEGRAM_WEBHOOK_SECRET: "test-webhook-secret",
            TELEGRAM_ALLOWED_CHAT_ID: "42",
          },
        },
      }),
    ],
  };
});
