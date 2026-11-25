import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const migrations = await readD1Migrations("./migrations");

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: migrations,
          OIDC_CLIENT_SECRET: "test-client-secret",
          INGEST_KEY_LR_KEY: "a".repeat(64),
          INGEST_KEY_BED_KEY: "b".repeat(64),
          INGEST_KEY_OFF_KEY: "c".repeat(64),
        },
      },
    }),
  ],
  test: { setupFiles: ["./test/setup.ts"] },
});
