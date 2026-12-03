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
          RUNTIME_CONFIG_VERSION: "1",
          ENVIRONMENT: "local",
          APP_ORIGIN: "http://127.0.0.1:8787",
          MAX_ARTIFACT_BYTES: "67108864",
          MAX_METADATA_BYTES: "1048576",
          SESSION_TTL_SECONDS: "28800",
          MAX_ACTIVE_SESSIONS_PER_TOKEN: "5",
          MAX_NEW_SESSIONS_PER_TOKEN_WINDOW: "10",
          SESSION_CREATE_WINDOW_SECONDS: "600",
          MAX_REQUEST_BODIES_PER_ISOLATE: "8",
          MAX_METADATA_PREPROCESSING_PER_ISOLATE: "2",
          REQUEST_BODY_READ_DEADLINE_MS: "15000",
          UPLOAD_BYTES_PER_REPOSITORY_WINDOW: "1073741824",
          UPLOAD_BYTES_PER_TOKEN_WINDOW: "536870912",
          UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "200",
          UPLOAD_WRITES_PER_TOKEN_WINDOW: "200",
          UPLOAD_BUDGET_WINDOW_SECONDS: "3600",
          GC_SCHEDULE_SECONDS: "300",
          GC_BATCH_LIMIT: "40",
          GC_CONCURRENCY: "4",
          GC_BACKLOG_LIMIT: "1000",
          CLEANUP_BATCH_LIMIT: "50",
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: {
    fileParallelism: false,
    include: ["tests/workers/**/*.test.ts"],
    setupFiles: ["./tests/workers/setup.ts"],
  },
});
