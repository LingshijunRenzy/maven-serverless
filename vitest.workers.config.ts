import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      remoteBindings: false,
      wrangler: {
        configPath: "./wrangler.local.jsonc",
      },
      miniflare: {
        bindings: {
          ENVIRONMENT: "local",
          APP_ORIGIN: "http://127.0.0.1:8787",
          MAX_ARTIFACT_BYTES: "67108864",
          MAX_METADATA_BYTES: "1048576",
          SESSION_TTL_SECONDS: "28800",
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: {
    include: ["tests/workers/**/*.test.ts"],
    setupFiles: ["./tests/workers/setup.ts"],
  },
});
